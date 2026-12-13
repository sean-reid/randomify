locals {
  hour       = 3600
  region     = "us-west-2"
  account_id = "559650868504"

  # One entry per scheduled job. Adding an entry adds its log group, execution
  # role, secrets, task definition, schedule and dead-letter queue.
  jobs = {
    "production-refresh" = {
      environment = "production", job = "refresh"
      cpu         = 4096, memory = 30720, storage = 120, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=12288" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(0 4 ? * SUN *)", spot = false
    }
    "production-resolve" = {
      environment = "production", job = "resolve"
      cpu         = 256, memory = 512, storage = 21, scratch = false
      env         = { RESOLVE_LIMIT = "180000", CHECKPOINT_SIZE = "25000" }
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
      cpu         = 4096, memory = 8192, storage = 120, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=6144", MB_CANDIDATE_LIMIT = "1000" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(30 3 ? * SUN *)", spot = true
    }
    "dev-load" = {
      environment = "dev", job = "load"
      cpu         = 4096, memory = 8192, storage = 120, scratch = true
      env         = { NODE_OPTIONS = "--max-old-space-size=6144", MB_CANDIDATE_LIMIT = "1000" }
      cap_seconds = 4 * local.hour, retry_age_seconds = 2 * local.hour
      cron        = "cron(0 2 ? * SUN *)", spot = true
    }
  }

  # The dev and staging load runs these steps, each as its own database role.
  load_roles = ["refresh", "resolve", "weights", "thumbs"]

  # A role's connection string lives at /randomify/<environment>/<role>/database-url,
  # where bin/rotate-neon-role writes it; the alert settings belong to the task.
  job_secrets = {
    for key, job in local.jobs : key => merge(
      {
        for role in(job.job == "load" ? local.load_roles : [job.job]) :
        (job.job == "load" ? "database-url-${role}" : "database-url") => {
          name     = "/randomify/${job.environment}/${role}/database-url"
          variable = job.job == "load" ? "DATABASE_URL_${upper(role)}" : "DATABASE_URL"
        }
      },
      {
        "healthcheck-url" = { name = "/randomify/${job.environment}/${job.job}/healthcheck-url", variable = "HEALTHCHECK_URL" }
        "ntfy-topic"      = { name = "/randomify/${job.environment}/${job.job}/ntfy-topic", variable = "NTFY_TOPIC" }
      },
    )
  }

  secrets = merge([
    for key, secrets in local.job_secrets : {
      for id, secret in secrets : "${key}/${id}" => { key = key, name = secret.name }
    }
  ]...)

  log_group_prefix = "/randomify/jobs"
}
