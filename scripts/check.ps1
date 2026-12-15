$ErrorActionPreference = 'Stop'
function Invoke-DwChecked {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Failed $Program ($LASTEXITCODE)" }
}
Invoke-DwChecked 'npm.cmd' @('ci','--ignore-scripts','--no-audit','--no-fund')
Invoke-DwChecked 'node' @('scripts/schema.mjs')
Invoke-DwChecked 'node' @('node_modules/typescript/bin/tsc','-p','tsconfig.json')
Invoke-DwChecked 'node' @('--test','--test-reporter=tap')
