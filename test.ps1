$img = [Convert]::ToBase64String([IO.File]::ReadAllBytes('D:\A\amazon-tshirt-images\tshirt_001.png'))
$body = @{imageBase64=$img; mimeType='image/png'; prompt='describe in one sentence'} | ConvertTo-Json -Compress
$bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
$resp = Invoke-RestMethod -Uri 'http://localhost:3000/api/compare' -Method Post -ContentType 'application/json; charset=utf-8' -Body $bytes
foreach ($r in $resp.results) {
    Write-Host "$($r.name): elapsed=$($r.elapsed)ms tokens=$($r.usage.total_tokens) content=$($r.content.Substring(0, [Math]::Min(50, $r.content.Length)))..."
}
