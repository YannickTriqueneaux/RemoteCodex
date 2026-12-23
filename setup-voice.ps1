param([string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote'))

$ErrorActionPreference = 'Stop'
$directory = Join-Path $StateDirectory 'whisper'
$name = 'ggml-base-q5_1.bin'
$model = Join-Path $directory $name
$expected = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'
New-Item -ItemType Directory -Path $directory -Force | Out-Null
if (-not (Test-Path -LiteralPath $model) -or (Get-FileHash -LiteralPath $model).Hash -ne $expected) {
    $temporary = Join-Path $directory ([guid]::NewGuid().ToString('N') + '.download')
    try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$name" -OutFile $temporary -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $temporary).Hash -ne $expected) { throw 'Le modele vocal telecharge est incorrect.' }
        Move-Item -LiteralPath $temporary -Destination $model -Force
    } finally {
        Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue
    }
}

$runtime = Join-Path $directory 'cpu-1.8.6'
$installed = Join-Path $runtime 'whisper-cli.exe'
if (-not (Test-Path -LiteralPath $installed)) {
    $archive = Join-Path $directory ([guid]::NewGuid().ToString('N') + '.zip')
    try {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.6/whisper-bin-x64.zip' -OutFile $archive -TimeoutSec 90
        if ((Get-FileHash -LiteralPath $archive).Hash -ne 'b07ea0b1b4115a38e1a7b07debf581f0b77d999925f8acb8f39d322b0ba0a822') {
            throw 'Le programme Whisper telecharge est incorrect.'
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($archive)
        try {
            $cli = $zip.Entries | Where-Object { $_.Name -eq 'whisper-cli.exe' } | Select-Object -First 1
            if (-not $cli) { throw 'Le programme Whisper est absent du paquet.' }
            New-Item -ItemType Directory -Path $runtime -Force | Out-Null
            $dlls = $zip.Entries | Where-Object { $_.Name -match '^[a-z0-9._-]+\.dll$' }
            foreach ($entry in @($dlls) + @($cli)) {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $runtime $entry.Name), $true)
            }
        } finally { $zip.Dispose() }
    } finally {
        Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue
    }
}

function Test-Whisper([string]$Executable) {
    $probe = Start-Process -FilePath $Executable -ArgumentList '--help' -WindowStyle Hidden -PassThru
    if ($probe.WaitForExit(5000)) { return $probe.ExitCode -in 0, 1 }
    Stop-Process -InputObject $probe -ErrorAction SilentlyContinue
    return $false
}

if (Test-Whisper $installed) { return }

if (-not (Get-Command cmake.exe -ErrorAction SilentlyContinue)) {
    throw 'Whisper ne demarre pas sur ce processeur. Installe CMake et Visual Studio 2022 Build Tools pour compiler la version compatible.'
}
$portable = Join-Path $directory 'portable-build-1.8.6'
$source = Join-Path $portable 'whisper.cpp-1.8.6'
$build = Join-Path $portable 'build'
$built = Join-Path $build 'bin\Release\whisper-cli.exe'
if (-not (Test-Path -LiteralPath $built)) {
    New-Item -ItemType Directory -Path $portable -Force | Out-Null
    $zip = Join-Path $portable 'source.zip'
    $sourceHash = 'b00a37581a423187b063d4c51a9b4441dacb8ee0335ceb289d32167038b29762'
    if (-not (Test-Path -LiteralPath $zip) -or (Get-FileHash -LiteralPath $zip).Hash -ne $sourceHash) {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://codeload.github.com/ggml-org/whisper.cpp/zip/refs/tags/v1.8.6' -OutFile $zip -TimeoutSec 90
    }
    if ((Get-FileHash -LiteralPath $zip).Hash -ne $sourceHash) { throw 'Source Whisper inattendue.' }
    if (-not (Test-Path -LiteralPath (Join-Path $source 'CMakeLists.txt'))) { Expand-Archive -LiteralPath $zip -DestinationPath $portable }
    & cmake.exe -S $source -B $build -G 'Visual Studio 17 2022' -A x64 -DGGML_NATIVE=OFF `
        -DGGML_AVX=OFF -DGGML_AVX2=OFF -DGGML_AVX512=OFF -DGGML_FMA=OFF -DGGML_F16C=OFF `
        -DGGML_BMI2=OFF -DGGML_OPENMP=OFF -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF
    if ($LASTEXITCODE -ne 0) { throw 'Configuration de Whisper impossible.' }
    & cmake.exe --build $build --config Release --target whisper-cli --parallel 6
    if ($LASTEXITCODE -ne 0) { throw 'Compilation de Whisper impossible.' }
}
if (-not (Test-Whisper $built)) { throw 'La version portable de Whisper ne demarre pas.' }
Copy-Item -LiteralPath $built -Destination $installed -Force
