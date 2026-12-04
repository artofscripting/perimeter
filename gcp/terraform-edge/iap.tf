# Identity-Aware Proxy ("Public apps that need authentication", option A, in
# ../public-edge.md). Optional: built only when enable_iap is true. The switch
# itself is the iap block of the backend service in main.tf.

locals {
  iap_count = var.enable_iap ? 1 : 0
}

resource "google_project_service" "iap" {
  count = local.iap_count

  project            = var.project_id
  service            = "iap.googleapis.com"
  disable_on_destroy = false
}

# Who may pass the login: the "IAP-secured Web App User" role, on this backend
# service only.
resource "google_iap_web_backend_service_iam_member" "users" {
  for_each = var.enable_iap ? toset(var.iap_members) : toset([])

  web_backend_service = google_compute_backend_service.app.name
  role                = "roles/iap.httpsResourceAccessor"
  member              = each.value

  depends_on = [google_project_service.iap]
}

data "google_project" "this" {
  count = local.iap_count

  project_id = var.project_id
}

# With the invoker IAM check back on, exactly one identity may call Cloud Run:
# the IAP service agent, which forwards requests only for signed-in visitors.
# If the apply reports that this service account does not exist, create it once
# with: gcloud beta services identity create --service=iap.googleapis.com
resource "google_cloud_run_v2_service_iam_member" "iap_invoker" {
  count = local.iap_count

  name     = google_cloud_run_v2_service.app.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:service-${data.google_project.this[0].number}@gcp-sa-iap.iam.gserviceaccount.com"

  depends_on = [google_project_service.iap]
}
