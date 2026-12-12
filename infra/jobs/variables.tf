variable "dns_catch_all_action" {
  description = "Action for names outside the DNS allow list: ALERT logs them, BLOCK refuses them."
  type        = string
  default     = "ALERT"

  validation {
    condition     = contains(["ALERT", "BLOCK"], var.dns_catch_all_action)
    error_message = "dns_catch_all_action must be ALERT or BLOCK."
  }
}
