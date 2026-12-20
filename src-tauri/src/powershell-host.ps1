# This host reads JSON requests on stdin. Dot-sourcing keeps variables,
# functions and the working directory alive between user-initiated commands.
$__pebble_utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $__pebble_utf8
[Console]::OutputEncoding = $__pebble_utf8
$OutputEncoding = $__pebble_utf8
$ProgressPreference = 'SilentlyContinue'

function global:__PebbleEmit($Record) {
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $Record -Compress -Depth 4))
    [Console]::Out.Flush()
}

while ($null -ne ($__pebble_line = [Console]::ReadLine())) {
    try {
        $__pebble_request = ConvertFrom-Json -InputObject $__pebble_line -ErrorAction Stop
        $__pebble_id = [string]$__pebble_request.id
        $global:__pebble_exit_code = 0
        $global:LASTEXITCODE = 0
        try {
            . ([ScriptBlock]::Create([string]$__pebble_request.command)) *>&1 |
                ForEach-Object {
                    if ($_ -is [System.Management.Automation.ErrorRecord]) {
                        $global:__pebble_exit_code = 1
                    }
                    $_
                } |
                Out-String -Stream -Width 180 |
                ForEach-Object {
                    $__pebble_text = [string]$_ + "`n"
                    for ($__pebble_offset = 0; $__pebble_offset -lt $__pebble_text.Length;) {
                        $__pebble_count = [Math]::Min(4096, $__pebble_text.Length - $__pebble_offset)
                        if ([char]::IsHighSurrogate($__pebble_text[$__pebble_offset + $__pebble_count - 1])) {
                            $__pebble_count--
                        }
                        __PebbleEmit @{ kind = 'output'; id = $__pebble_id; text = $__pebble_text.Substring($__pebble_offset, $__pebble_count) }
                        $__pebble_offset += $__pebble_count
                    }
                }
            if ($LASTEXITCODE -ne 0) { $global:__pebble_exit_code = $LASTEXITCODE }
        } catch {
            $global:__pebble_exit_code = 1
            __PebbleEmit @{ kind = 'output'; id = $__pebble_id; text = ($_ | Out-String) }
        }
        $__pebble_location = Get-Location
        if ($__pebble_location.Provider.Name -eq 'FileSystem') {
            [Environment]::CurrentDirectory = $__pebble_location.ProviderPath
        }
        __PebbleEmit @{
            kind = 'done'; id = $__pebble_id; exit_code = $global:__pebble_exit_code
            cwd = [Environment]::CurrentDirectory
        }
    } catch {
        __PebbleEmit @{ kind = 'output'; id = ''; text = ($_ | Out-String) }
    }
}
