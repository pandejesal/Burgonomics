param(
  [string]$Project = "burgonomics-prod",
  [string]$Bucket = "gs://burgonomics-prod-backups",
  [string]$Prefix = "firestore",
  [switch]$Wait
)

# Firestore export for off-site retention.
# Run from an operator machine with gcloud authenticated to the target project.
# The bucket must already exist, be in a controlled project, and have Object
# Lifecycle rules (see docs/BACKUP_AND_RESTORE.md). This script never deletes.

$ErrorActionPreference = "Stop"

if (-not (Get-Command gcloud -ErrorAction SilentlyContinue)) {
  throw "gcloud is not installed or not on PATH."
}

$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss")
$destination = "$Bucket/$Prefix/$stamp"

$arguments = @("firestore", "export", $destination, "--project", $Project)
if (-not $Wait) { $arguments += "--async" }

Write-Host "Starting Firestore export: $destination"
& gcloud @arguments
if ($LASTEXITCODE -ne 0) {
  throw "Firestore export failed with exit code $LASTEXITCODE."
}

Write-Host "Export accepted. Verify the operation with:"
Write-Host "  gcloud firestore operations list --project $Project"
Write-Host "Then confirm the export appears under $destination."
