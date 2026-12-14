variable "dns_catch_all_action" {
  description = "Action for names outside the DNS allow list: ALERT logs them, BLOCK refuses them."
  type        = string
  default     = "ALERT"

  validation {
    condition     = contains(["ALERT", "BLOCK"], var.dns_catch_all_action)
    error_message = "dns_catch_all_action must be ALERT or BLOCK."
  }
}

variable "image_digest" {
  description = "Digest of the pipeline image in ECR, as sha256:<64 hex>. Seeds each environment's pipeline-image parameter when it is created; deploys own it after that."
  type        = string

  validation {
    condition     = can(regex("^sha256:[a-f0-9]{64}$", var.image_digest))
    error_message = "image_digest must look like sha256:<64 lowercase hex characters>."
  }
}

variable "enabled_jobs" {
  description = "Keys of the jobs map whose schedules are enabled. Every other schedule is created disabled."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for key in var.enabled_jobs : contains(keys(local.jobs), key)])
    error_message = "enabled_jobs holds a key that is not in the jobs map."
  }
}

variable "alert_email" {
  description = "Address that receives the alert emails. Pass it with -var or a gitignored tfvars file."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alert_email))
    error_message = "alert_email must be an email address."
  }
}
