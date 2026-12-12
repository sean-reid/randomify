locals {
  hour       = 3600
  region     = "us-west-2"
  account_id = "559650868504"

  # One entry per scheduled job. Adding an entry adds its log group, execution
  # role, secrets, task definition, schedule and dead-letter queue.
  jobs = {
    "production-refresh" = {
      environment = "production", job = "refresh"
      cpu         = 4096, memory = 30720, storage = 60, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=12288" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(0 4 ? * SUN *)", spot = false
    }
    "production-resolve" = {
      environment = "production", job = "resolve"
      cpu         = 256, memory = 512, storage = 21, scratch = false
      env         = {}
      cap_seconds = 5 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(0 6,18 * * ? *)", spot = true
    }
    "production-weights" = {
      environment = "production", job = "weights"
      cpu         = 1024, memory = 2048, storage = 21, scratch = false
      env         = {}
      cap_seconds = local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(0 5 * * ? *)", spot = true
    }
    "production-thumbs" = {
      environment = "production", job = "thumbs"
      cpu         = 256, memory = 512, storage = 21, scratch = false
      env         = {}
      cap_seconds = local.hour / 2, retry_age_seconds = local.hour / 2
      cron        = "cron(0 * * * ? *)", spot = true
    }
    "staging-load" = {
      environment = "staging", job = "load"
      cpu         = 2048, memory = 8192, storage = 30, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=6144", MB_CANDIDATE_LIMIT = "1000" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(45 3 ? * SUN *)", spot = true
    }
    "dev-load" = {
      environment = "dev", job = "load"
      cpu         = 2048, memory = 8192, storage = 30, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=6144", MB_CANDIDATE_LIMIT = "1000" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(15 3 ? * SUN *)", spot = true
    }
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
