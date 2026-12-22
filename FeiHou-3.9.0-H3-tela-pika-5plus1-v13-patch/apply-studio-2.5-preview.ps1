param(
    [Parameter(Mandatory = $true)]
    [string]$StudioRoot,
    [switch]$Check
)

$ErrorActionPreference = "Stop"
$serverPath = Join-Path $StudioRoot "webui\server.py"
if (-not (Test-Path $serverPath -PathType Leaf)) {
    throw "找不到 Studio 后端文件：$serverPath"
}

$text = [System.IO.File]::ReadAllText($serverPath, [System.Text.Encoding]::UTF8)
$newline = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }

$oldSignature = '    def job_preview(self, jid, have):'
$newSignature = '    def job_preview(self, jid, have, as_png=False):'
$oldHeader = '        self.send_header("Content-Type", "video/mp4")'
$newHeader = @(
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
    '                    return self.send_json({"ok": False, "error": "采样预览转 PNG 失败"}, 502)'
    '                data = converted.stdout'
    '                content_type = "image/png"'
    '            except Exception as e:'
    '                return self.send_json({"ok": False, "error": "采样预览转 PNG 失败：" + str(e)[:160]}, 502)'
    '            finally:'
    '                if temp_path:'
    '                    try:'
    '                        os.unlink(temp_path)'
    '                    except OSError:'
    '                        pass'
    '        self.send_header("Content-Type", content_type)'
) -join $newline

$oldRoute = '            return self.job_preview(q.get("id", [""])[0], q.get("have", [""])[0])'
$newRoute = @(
    '            return self.job_preview(q.get("id", [""])[0], q.get("have", [""])[0],'
    '                                    q.get("format", [""])[0].lower() == "png")'
) -join $newline

$alreadyApplied = $text.Contains($newSignature) -and
    $text.Contains('self.send_header("Content-Type", content_type)') -and
    $text.Contains('q.get("format", [""])[0].lower() == "png"')
if ($alreadyApplied) {
    Write-Host "Studio 2.5 预览适配已经应用，无需重复修改。"
    exit 0
}

if (-not $text.Contains($oldSignature)) {
    throw "Studio 2.5 的 job_preview 函数签名与预期不符；未修改文件。"
}
if (-not $text.Contains($oldHeader)) {
    throw "找不到 Studio 2.5 原始 MP4 Content-Type 行；未修改文件。"
}
if (-not $text.Contains($oldRoute)) {
    throw "找不到 Studio 2.5 原始 /api/preview 路由；未修改文件。"
}
if ($text.IndexOf($oldHeader) -ne $text.LastIndexOf($oldHeader)) {
    throw "Content-Type 匹配到多处，拒绝自动修改。"
}

if ($Check) {
    Write-Host "Studio 2.5 预览补丁检查通过；尚未写入文件。"
    exit 0
}

$backupPath = "$serverPath.pre-v13.bak"
if (-not (Test-Path $backupPath)) {
    Copy-Item $serverPath $backupPath
}
$updated = $text.Replace($oldSignature, $newSignature).
    Replace($oldHeader, $newHeader).
    Replace($oldRoute, $newRoute)
[System.IO.File]::WriteAllText($serverPath, $updated, [System.Text.UTF8Encoding]::new($false))
Write-Host "已更新 Studio 2.5 webui/server.py。原文件备份：$backupPath"
