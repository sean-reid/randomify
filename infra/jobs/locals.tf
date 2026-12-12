locals {
  region     = "us-west-2"
  account_id = "559650868504"

  # One entry per scheduled job. Adding a line here adds its log group,
  # execution role and secret parameters.
  jobs = {
    "production-refresh" = { environment = "production", job = "refresh" }
    "production-resolve" = { environment = "production", job = "resolve" }
    "production-weights" = { environment = "production", job = "weights" }
    "production-thumbs"  = { environment = "production", job = "thumbs" }
    "staging-load"       = { environment = "staging", job = "load" }
    "dev-load"           = { environment = "dev", job = "load" }
  }

  secret_names = ["database-url", "healthcheck-url", "ntfy-topic"]

  secrets = {
    for pair in setproduct(keys(local.jobs), local.secret_names) :
    "${pair[0]}/${pair[1]}" => {
      key  = pair[0]
      name = "/randomify/${local.jobs[pair[0]].environment}/${local.jobs[pair[0]].job}/${pair[1]}"
    }
  }

  log_group_prefix = "/randomify/jobs"
}
