# Every 10 s: total CPU, free memory, disk queue and the top processes by CPU since the last sample.
$out = $args[0]
$prev = @{}
$start = Get-Date
while ($true) {
  $now = Get-Date
  $cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  $os = Get-CimInstance Win32_OperatingSystem
  $disks = Get-CimInstance Win32_PerfFormattedData_PerfDisk_LogicalDisk | Where-Object { $_.Name -in 'C:','D:' } | ForEach-Object { "{0}q={1}/busy={2}%" -f $_.Name, $_.CurrentDiskQueueLength, $_.PercentDiskTime }
  $procs = Get-Process | Where-Object { $_.CPU -ne $null }
  $delta = foreach ($p in $procs) {
    $key = "$($p.Id)"
    $d = $p.CPU - ($prev[$key] ?? 0)
    $prev[$key] = $p.CPU
    [pscustomobject]@{ Name = $p.ProcessName; Id = $p.Id; D = $d }
  }
  $byName = $delta | Group-Object Name | ForEach-Object { [pscustomobject]@{ Name = $_.Name; N = $_.Count; D = ($_.Group | Measure-Object D -Sum).Sum } } | Sort-Object D -Descending | Select-Object -First 6
  $hot = $delta | Where-Object { $_.Name -eq 'svchost' -and $_.D -gt 1 } | Sort-Object D -Descending | Select-Object -First 2
  $svc = ($hot | ForEach-Object { $id = $_.Id; " [svchost {0:N1}s: {1}]" -f $_.D, ((Get-CimInstance Win32_Service -Filter "ProcessId=$id").Name -join ",") }) -join ""
  $top = ($byName | ForEach-Object { "{0}x{1}={2:N1}s" -f $_.Name, $_.N, $_.D }) -join " "
  $line = "{0,5:N0}s cpu={1,3}% free={2,5:N0}MB {3} | {4}{5}" -f ($now - $start).TotalSeconds, $cpu, ($os.FreePhysicalMemory / 1024), ($disks -join " "), $top, $svc
  Add-Content -Path $out -Value $line
  Start-Sleep -Seconds 10
}
