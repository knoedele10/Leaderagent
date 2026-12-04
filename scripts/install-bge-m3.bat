@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "DEFAULT_URL=https://github.com/knoedele10/Leaderagent/releases/download/models-bge-m3/bge-m3-ollama.zip"
if not defined BGE_M3_URL set "BGE_M3_URL=%DEFAULT_URL%"
set "EXPECTED_ZIP_SHA=2721840251e32fc2bea859e2e9257362b91ce83bd13e7c2b3512d157d0a23d4b"
set "EXPECTED_BLOB_SHA=daec91ffb5dd0c27411bd71f29932917c49cf529a641d0168496c3a501e3062c"
set "PAUSE_ON_EXIT=1"
if /I "%~1"=="--no-pause" set "PAUSE_ON_EXIT=0"
if defined BGE_M3_NO_PAUSE set "PAUSE_ON_EXIT=0"

echo ============================================================
echo   Leaderagent Embedding Model Installer (bge-m3:latest)
echo ============================================================

set "OLLAMA_EXE="
for /f "delims=" %%I in ('where ollama 2^>nul') do (
  if not defined OLLAMA_EXE set "OLLAMA_EXE=%%I"
)
if not defined OLLAMA_EXE if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_EXE if exist "%ProgramFiles%\Ollama\ollama.exe" set "OLLAMA_EXE=%ProgramFiles%\Ollama\ollama.exe"

if not defined OLLAMA_EXE (
  echo [1/5] Ollama not found. Attempting winget installation...
  where winget >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] Neither Ollama nor winget was found.
    echo Please install Ollama manually from https://ollama.com/download/windows and re-run this script.
    goto :fail
  )
  winget install -e --id Ollama.Ollama --accept-package-agreements --accept-source-agreements
  if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
  if not defined OLLAMA_EXE if exist "%ProgramFiles%\Ollama\ollama.exe" set "OLLAMA_EXE=%ProgramFiles%\Ollama\ollama.exe"
  if not defined OLLAMA_EXE (
    for /f "delims=" %%I in ('where ollama 2^>nul') do (
      if not defined OLLAMA_EXE set "OLLAMA_EXE=%%I"
    )
  )
  if not defined OLLAMA_EXE (
    echo [ERROR] Ollama executable still not found after winget install.
    echo Reopen your terminal or install from https://ollama.com/download/windows.
    goto :fail
  )
) else (
  echo [1/5] Found Ollama: "%OLLAMA_EXE%"
)

if defined OLLAMA_MODELS (
  set "MODELS_DIR=%OLLAMA_MODELS%"
) else (
  set "MODELS_DIR=%USERPROFILE%\.ollama\models"
)
if not exist "%MODELS_DIR%" mkdir "%MODELS_DIR%"
echo [2/5] Target OLLAMA_MODELS directory: "%MODELS_DIR%"

set "ZIP_FILE="
set "CLEANUP_ZIP=0"
if exist "%~dp0bge-m3-ollama.zip" set "ZIP_FILE=%~dp0bge-m3-ollama.zip"
if not defined ZIP_FILE if exist "%CD%\bge-m3-ollama.zip" set "ZIP_FILE=%CD%\bge-m3-ollama.zip"
if not defined ZIP_FILE if exist "%~dp0..\.data\bge-m3-ollama.zip" set "ZIP_FILE=%~dp0..\.data\bge-m3-ollama.zip"

if defined ZIP_FILE (
  echo [3/5] Using local archive: "%ZIP_FILE%"
) else (
  set "ZIP_FILE=%TEMP%\leader-bge-m3-ollama.zip"
  set "CLEANUP_ZIP=1"
  echo [3/5] Downloading bge-m3-ollama.zip [approx 1.1 GB] from GitHub Release...
  echo       URL: %BGE_M3_URL%
  curl.exe -fL --retry 3 --retry-delay 2 --progress-bar -o "!ZIP_FILE!" "%BGE_M3_URL%"
  if errorlevel 1 (
    if exist "!ZIP_FILE!" del /q "!ZIP_FILE!"
    echo [ERROR] Download failed. You can place bge-m3-ollama.zip next to this script for offline install,
    echo         or set BGE_M3_URL to an accessible mirror URL before running.
    goto :fail
  )
  call :verify_sha256 "!ZIP_FILE!" "%EXPECTED_ZIP_SHA%"
  if errorlevel 1 (
    del /q "!ZIP_FILE!"
    echo [ERROR] Downloaded zip SHA-256 verification failed.
    goto :fail
  )
)

echo [4/5] Extracting model manifest and blobs to "%MODELS_DIR%"...
where tar.exe >nul 2>nul
if not errorlevel 1 (
  tar.exe -xf "%ZIP_FILE%" -C "%MODELS_DIR%"
) else (
  powershell -NoProfile -Command "Expand-Archive -LiteralPath '%ZIP_FILE%' -DestinationPath '%MODELS_DIR%' -Force"
)
if errorlevel 1 (
  echo [ERROR] Archive extraction failed.
  goto :fail
)
if "%CLEANUP_ZIP%"=="1" if exist "%ZIP_FILE%" del /q "%ZIP_FILE%"

set "MAIN_BLOB=%MODELS_DIR%\blobs\sha256-%EXPECTED_BLOB_SHA%"
set "MANIFEST_FILE=%MODELS_DIR%\manifests\registry.ollama.ai\library\bge-m3\latest"
if not exist "%MANIFEST_FILE%" (
  echo [ERROR] Missing manifest after extraction: "%MANIFEST_FILE%"
  goto :fail
)
if not exist "%MAIN_BLOB%" (
  echo [ERROR] Missing model weight blob after extraction: "%MAIN_BLOB%"
  goto :fail
)
call :verify_sha256 "%MAIN_BLOB%" "%EXPECTED_BLOB_SHA%"
if errorlevel 1 (
  echo [ERROR] Model weight blob SHA-256 mismatch.
  goto :fail
)

echo [5/5] Verifying Ollama service and bge-m3:latest embedding API...
set "OLLAMA_MODELS=%MODELS_DIR%"
curl.exe -fsS --noproxy 127.0.0.1,localhost "http://127.0.0.1:11434/api/tags" >nul 2>nul
if errorlevel 1 (
  echo       Starting Ollama background service with OLLAMA_MODELS="%MODELS_DIR%"...
  start "" /b "%OLLAMA_EXE%" serve >nul 2>nul
  set "READY=0"
  for /L %%N in (1,1,20) do (
    curl.exe -fsS --noproxy 127.0.0.1,localhost "http://127.0.0.1:11434/api/tags" >nul 2>nul
    if not errorlevel 1 (
      set "READY=1"
      goto :ollama_ready
    )
    powershell -NoProfile -Command "Start-Sleep -Milliseconds 500" >nul 2>nul
  )
)
:ollama_ready
"%OLLAMA_EXE%" list
curl.exe -fsS --noproxy 127.0.0.1,localhost -H "Content-Type: application/json" -d "{\"model\":\"bge-m3:latest\",\"input\":\"hello\"}" "http://127.0.0.1:11434/v1/embeddings" >nul 2>nul
if errorlevel 1 (
  echo [WARN] Files verified on disk, but localhost:11434 embeddings probe did not respond.
  echo        If another Ollama instance was already running under a different OLLAMA_MODELS path,
  echo        restart Ollama with OLLAMA_MODELS="%MODELS_DIR%" and check: ollama list
  goto :done
)
echo [SUCCESS] bge-m3:latest installed and verified at "%MODELS_DIR%"!

:done
if "%PAUSE_ON_EXIT%"=="1" pause
exit /b 0

:fail
if "%PAUSE_ON_EXIT%"=="1" pause
exit /b 1

:verify_sha256
set "CHK_ACTUAL="
for /f "skip=1 delims=" %%H in ('certutil -hashfile "%~1" SHA256 2^>nul') do (
  if not defined CHK_ACTUAL (
    set "LINE=%%H"
    set "LINE=!LINE: =!"
    if not "!LINE!"=="" if /I not "!LINE:~0,8!"=="CertUtil" set "CHK_ACTUAL=!LINE!"
  )
)
if not defined CHK_ACTUAL (
  for /f "delims=" %%H in ('powershell -NoProfile -Command "(Get-FileHash -LiteralPath '%~1' -Algorithm SHA256).Hash" 2^>nul') do (
    set "CHK_ACTUAL=%%H"
  )
)
if /I "%CHK_ACTUAL%"=="%~2" exit /b 0
echo       Expected SHA-256: %~2
echo       Actual   SHA-256: %CHK_ACTUAL%
exit /b 1
