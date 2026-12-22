param(
    [Parameter(Mandatory = $true)]
    [string]$StudioRoot,
    [switch]$Check
)

$ErrorActionPreference = "Stop"
$serverPath = Join-Path $StudioRoot "webui\server.py"
if (-not (Test-Path $serverPath -PathType Leaf)) {
    throw "Studio backend file not found: $serverPath"
}

$text = [System.IO.File]::ReadAllText($serverPath, [System.Text.Encoding]::UTF8)
$newline = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }

$oldSignature = '    def job_preview(self, jid, have):'
$newSignature = '    def job_preview(self, jid, have, as_png=False):'
$oldHeader = '        self.send_header("Content-Type", "video/mp4")'
$newHeaderLines = @(
    '        content_type = "video/mp4"'
    '        if as_png:'
    '            temp_path = None'
    '            try:'
    '                with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as temp:'
    '                    temp.write(data)'
    '                    temp_path = temp.name'
    '                converted = subprocess.run('
    '                    ["ffmpeg", "-hide_banner", "-loglevel", "error", "-sseof", "-0.2",'
    '                     "-i", temp_path, "-frames:v", "1", "-f", "image2pipe",'
    '                     "-vcodec", "png", "pipe:1"],'
    '                    capture_output=True, timeout=15, creationflags=NOFLAGS)'
    '                if converted.returncode != 0 or not converted.stdout:'
    '                    return self.send_json({"ok": False, "error": "preview PNG conversion failed"}, 502)'
    '                data = converted.stdout'
    '                content_type = "image/png"'
    '            except Exception as e:'
    '                return self.send_json({"ok": False, "error": "preview PNG conversion failed: " + str(e)[:160]}, 502)'
    '            finally:'
    '                if temp_path:'
    '                    try:'
    '                        os.unlink(temp_path)'
    '                    except OSError:'
    '                        pass'
    '        self.send_header("Content-Type", content_type)'
)
$newHeader = [string]::Join($newline, $newHeaderLines)

$oldRoute = '            return self.job_preview(q.get("id", [""])[0], q.get("have", [""])[0])'
$newRouteLines = @(
    '            return self.job_preview(q.get("id", [""])[0], q.get("have", [""])[0],'
    '                                    q.get("format", [""])[0].lower() == "png")'
)
$newRoute = [string]::Join($newline, $newRouteLines)

$alreadyApplied = $text.Contains($newSignature) -and
    $text.Contains('self.send_header("Content-Type", content_type)') -and
    $text.Contains('q.get("format", [""])[0].lower() == "png"')
if ($alreadyApplied) {
    Write-Output "Studio preview adapter is already applied."
    exit 0
}

if (-not $text.Contains($oldSignature)) { throw "Expected job_preview signature not found." }
if (-not $text.Contains($oldHeader)) { throw "Expected MP4 Content-Type header not found." }
if (-not $text.Contains($oldRoute)) { throw "Expected /api/preview route not found." }
if ($text.IndexOf($oldHeader) -ne $text.LastIndexOf($oldHeader)) {
    throw "MP4 Content-Type header is not unique; refusing to edit."
}

if ($Check) {
    Write-Output "Studio 2.5 preview adapter check passed; no file written."
    exit 0
}

$backupPath = "$serverPath.pre-v13.bak"
if (-not (Test-Path $backupPath)) { Copy-Item $serverPath $backupPath }
$updated = $text.Replace($oldSignature, $newSignature).Replace($oldHeader, $newHeader).Replace($oldRoute, $newRoute)
[System.IO.File]::WriteAllText($serverPath, $updated, [System.Text.UTF8Encoding]::new($false))
Write-Output "Studio preview adapter applied. Backup: $backupPath"
