[CmdletBinding()]
param(
  [string]$SupabaseRoot = 'D:\AI Factory\supabase-ai-factory',
  [string]$BackendRoot = 'D:\AI Factory\Backend-AI-Factory',
  [string]$FrontendRoot = 'D:\AI Factory\Source-AI-Website'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Read-DotEnv {
  param([string]$Path)

  $values = @{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') {
      $value = $matches[2].Trim()
      if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      $values[$matches[1]] = $value
    }
  }
  return $values
}

function New-RandomSecret {
  $bytes = New-Object byte[] 32
  $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $generator.GetBytes($bytes)
  } finally {
    $generator.Dispose()
  }
  return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

if (-not (Test-Path -LiteralPath (Join-Path $SupabaseRoot '.env'))) {
  throw "Supabase env file was not found: $SupabaseRoot\.env"
}
if (-not (Test-Path -LiteralPath $BackendRoot)) {
  throw "Backend directory was not found: $BackendRoot"
}
if (-not (Test-Path -LiteralPath $FrontendRoot)) {
  throw "Frontend directory was not found: $FrontendRoot"
}

$supabase = Read-DotEnv (Join-Path $SupabaseRoot '.env')
foreach ($requiredKey in @('POSTGRES_PASSWORD', 'SERVICE_ROLE_KEY', 'ANON_KEY', 'API_EXTERNAL_URL')) {
  if (-not $supabase[$requiredKey]) {
    throw "Required Supabase value is missing: $requiredKey"
  }
}

$databasePassword = [Uri]::EscapeDataString($supabase['POSTGRES_PASSWORD'])
$masterPrompt = @'
You are the master director for an educational six-scene video. Transform the lesson into exactly six connected ten-second scenes. Keep one consistent main character, teach one clear idea per scene, write natural Vietnamese voiceover, and provide a complete timeline from 0 to 10 seconds without gaps. Every storyboard prompt must request one real 3x3 contact sheet with exactly nine clearly separated panels. Return only the requested JSON schema.
'@
$masterPromptB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($masterPrompt.Trim()))
$existingBackendEnvPath = Join-Path $BackendRoot '.env'
$existingBackendEnv = if (Test-Path -LiteralPath $existingBackendEnvPath) {
  Read-DotEnv $existingBackendEnvPath
} else {
  @{}
}
$mediaSessionSecret = if ($existingBackendEnv['MEDIA_SESSION_SECRET']) {
  $existingBackendEnv['MEDIA_SESSION_SECRET']
} else {
  New-RandomSecret
}
$apiExternalUrl = $supabase['API_EXTERNAL_URL'].TrimEnd('/')

$backendEnv = @(
  'NODE_ENV=development',
  'API_HOST=0.0.0.0',
  'API_PORT=57330',
  'LOG_LEVEL=info',
  'TRUST_PROXY=false',
  'ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,http://localhost:5175,http://127.0.0.1:5175,http://192.168.46.21:5173',
  'JSON_BODY_LIMIT=1mb',
  'UPLOAD_MAX_BYTES=12582912',
  'RATE_LIMIT_WINDOW_MS=60000',
  'RATE_LIMIT_MAX_REQUESTS=120',
  'SHUTDOWN_GRACE_MS=15000',
  "DATABASE_URL=postgresql://postgres.ai_factory:$databasePassword@127.0.0.1:57322/postgres",
  'DATABASE_POOL_MAX=10',
  'DATABASE_IDLE_TIMEOUT_MS=30000',
  'DATABASE_STATEMENT_TIMEOUT_MS=30000',
  'SUPABASE_URL=http://127.0.0.1:57321',
  "SUPABASE_PUBLISHABLE_KEY=$($supabase['ANON_KEY'])",
  "SUPABASE_SECRET_KEY=$($supabase['SERVICE_ROLE_KEY'])",
  'SUPABASE_JWKS_URL=http://127.0.0.1:57321/auth/v1/.well-known/jwks.json',
  'SUPABASE_JWT_SECRET=',
  "SUPABASE_JWT_ISSUER=$apiExternalUrl",
  'SUPABASE_JWT_AUDIENCE=authenticated',
  'AUTH_ACCESS_COOKIE=ai_factory_access',
  'AUTH_REFRESH_COOKIE=ai_factory_refresh',
  'AUTH_REFRESH_TTL_SECONDS=2592000',
  'AUTH_USERNAME_DOMAIN=ai-factory.local',
  'ASSET_BUCKET=ai-factory-assets',
  'STORAGE_REQUEST_TIMEOUT_MS=60000',
  "MEDIA_SESSION_SECRET=$mediaSessionSecret",
  'MEDIA_SESSION_TTL_SECONDS=900',
  'COOKIE_SECURE=false',
  'COOKIE_SAME_SITE=lax',
  'GEMINI_API_KEY=',
  'GEMINI_SCRIPT_MODEL=gemini-3.7-flash',
  'GEMINI_STORYBOARD_MODEL=gemini-3.1-flash-image',
  'GEMINI_REVIEW_MODEL=gemini-3.7-flash',
  'GEMINI_VIDEO_PROMPT_MODEL=gemini-3.7-flash',
  'GEMINI_VIDEO_MODEL=gemini-omni-flash-preview',
  'GEMINI_TTS_MODEL=gemini-3.1-flash-tts-preview',
  'GEMINI_TTS_VOICE=Kore',
  "CONTENT_MASTER_PROMPT_B64=$masterPromptB64",
  'CONTENT_PROMPT_VERSION=v1',
  'PROVIDER_TIMEOUT_MS=600000',
  'PROVIDER_POLL_INTERVAL_MS=5000',
  'PROVIDER_MAX_RETRIES=3',
  'STORYBOARD_QUALITY_MAX_ATTEMPTS=3',
  'JOB_POLL_INTERVAL_MS=1000',
  'JOB_LEASE_SECONDS=900',
  'JOB_MAX_ATTEMPTS=4',
  'WORKER_CONCURRENCY=2',
  'WORKER_ID=',
  'FFMPEG_PATH=ffmpeg',
  'FFPROBE_PATH=ffprobe',
  'MEDIA_TARGET_DURATION_SECONDS=10',
  'MEDIA_VIDEO_FPS=30',
  'MEDIA_AUDIO_LOUDNESS_LUFS=-16',
  'TEMP_DIR=.temp'
)

$frontendEnv = @(
  'VITE_API_BASE_URL=/api/v1',
  'API_PROXY_TARGET=http://localhost:57330'
)

$dockerBackendEnv = $backendEnv | ForEach-Object {
  $_.Replace('@127.0.0.1:57322', '@host.docker.internal:57322').Replace(
    'http://127.0.0.1:57321',
    'http://192.168.46.21:57421'
  )
}

[IO.File]::WriteAllLines((Join-Path $BackendRoot '.env'), $backendEnv, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllLines((Join-Path $BackendRoot '.env.docker'), $dockerBackendEnv, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllLines((Join-Path $FrontendRoot '.env.local'), $frontendEnv, [Text.UTF8Encoding]::new($false))

Write-Output "Backend env written: $BackendRoot\.env"
Write-Output "Docker backend env written: $BackendRoot\.env.docker"
Write-Output "Frontend env written: $FrontendRoot\.env.local"
if ([string]::IsNullOrWhiteSpace($supabase['ANON_KEY'])) {
  throw 'Frontend publishable key was empty'
}
Write-Warning 'GEMINI_API_KEY is intentionally empty because no Google AI Studio key was available on this machine.'
