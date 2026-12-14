locals {
  schedule_names = concat(keys(local.jobs), ["watchdog"])
}

resource "aws_sqs_queue" "dlq" {
  for_each = toset(local.schedule_names)

  name                      = "randomify-${each.key}-schedule-dlq"
  kms_master_key_id         = aws_kms_key.jobs.arn
  message_retention_seconds = 14 * 24 * 3600
}

resource "aws_scheduler_schedule_group" "this" {
  for_each = toset(["jobs", "watchdog"])

  name = "randomify-${each.key}"
}

data "aws_iam_policy_document" "scheduler_trust" {
  for_each = aws_scheduler_schedule_group.this

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [each.value.arn]
    }
  }
}

data "aws_iam_policy_document" "scheduler_jobs" {
  statement {
    sid       = "RunJobTasks"
    actions   = ["ecs:RunTask"]
    resources = flatten([for task in aws_ecs_task_definition.job : [task.arn_without_revision, "${task.arn_without_revision}:*"]])

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.jobs.arn]
    }
  }

  statement {
    sid       = "PassExecutionRoles"
    actions   = ["iam:PassRole"]
    resources = [for role in aws_iam_role.execution : role.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "StartPipeline"
    actions   = ["states:StartExecution"]
    resources = [aws_sfn_state_machine.pipeline.arn]
  }

  statement {
    sid       = "DeadLetter"
    actions   = ["sqs:SendMessage"]
    resources = [for key in keys(local.jobs) : aws_sqs_queue.dlq[key].arn]
  }

  statement {
    sid       = "EncryptDeadLetter"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.jobs.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["sqs.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "randomify-job-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust["jobs"].json
}

resource "aws_iam_role_policy" "scheduler" {
  name   = "run-jobs"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler_jobs.json
}

resource "aws_scheduler_schedule" "job" {
  for_each = { for key, job in local.jobs : key => job if key != "production-refresh" }

  name                         = "randomify-${each.key}"
  group_name                   = aws_scheduler_schedule_group.this["jobs"].name
  schedule_expression          = each.value.cron
  schedule_expression_timezone = "America/Los_Angeles"
  state                        = contains(var.enabled_jobs, each.key) ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_ecs_cluster.jobs.arn
    role_arn = aws_iam_role.scheduler.arn

    dead_letter_config {
      arn = aws_sqs_queue.dlq[each.key].arn
    }

    retry_policy {
      maximum_event_age_in_seconds = each.value.retry_age_seconds
      maximum_retry_attempts       = 20
    }

    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.job[each.key].arn_without_revision
      task_count          = 1
      platform_version    = "LATEST"

      capacity_provider_strategy {
        capacity_provider = each.value.spot ? "FARGATE_SPOT" : "FARGATE"
        weight            = 1
      }

      network_configuration {
        assign_public_ip = true
        security_groups  = [aws_security_group.jobs.id]
        subnets          = aws_subnet.public[*].id
      }
    }
  }
}

moved {
  from = aws_scheduler_schedule.job["production-refresh"]
  to   = aws_scheduler_schedule.pipeline
}

resource "aws_scheduler_schedule" "pipeline" {
  name                         = "randomify-production-refresh"
  group_name                   = aws_scheduler_schedule_group.this["jobs"].name
  schedule_expression          = local.jobs["production-refresh"].cron
  schedule_expression_timezone = "America/Los_Angeles"
  state                        = contains(var.enabled_jobs, "production-refresh") ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_sfn_state_machine.pipeline.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({})

    dead_letter_config {
      arn = aws_sqs_queue.dlq["production-refresh"].arn
    }

    retry_policy {
      maximum_event_age_in_seconds = local.jobs["production-refresh"].retry_age_seconds
      maximum_retry_attempts       = 20
    }
  }
}
