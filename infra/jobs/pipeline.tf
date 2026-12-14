locals {
  pipeline_jobs     = ["production-refresh", "production-resolve", "production-weights", "production-thumbs"]
  pipeline_name     = "randomify-production-pipeline"
  pipeline_headroom = 15 * 60
  pipeline_reruns   = 2

  pipeline_retry = {
    interval_seconds = 30
    max_attempts     = 3
    backoff_rate     = 2
  }

  pipeline_backoff_seconds = sum([
    for attempt in range(local.pipeline_retry.max_attempts) :
    local.pipeline_retry.interval_seconds * pow(local.pipeline_retry.backoff_rate, attempt)
  ])

  # Worst case per state: every start attempt, then every Spot rerun.
  pipeline_total_timeout_seconds = sum([
    for key in local.pipeline_jobs :
    (local.jobs[key].spot ? 1 + local.pipeline_reruns : 1) * (
      local.pipeline_steps[key].timeout_seconds * (1 + local.pipeline_retry.max_attempts) + local.pipeline_backoff_seconds
    )
  ])

  pipeline_steps = {
    for key in local.pipeline_jobs : key => {
      task_definition_arn = aws_ecs_task_definition.job[key].arn_without_revision
      timeout_seconds     = local.jobs[key].cap_seconds + local.pipeline_headroom
      capacity_provider   = local.jobs[key].spot ? "FARGATE_SPOT" : "FARGATE"
    }
  }

  pipeline_definition = templatefile("${path.module}/state-machines/production-pipeline.asl.json", {
    cluster_arn            = aws_ecs_cluster.jobs.arn
    security_group_id      = aws_security_group.jobs.id
    subnet_ids             = aws_subnet.public[*].id
    steps                  = local.pipeline_steps
    total_timeout_seconds  = local.pipeline_total_timeout_seconds
    retry_interval_seconds = local.pipeline_retry.interval_seconds
    retry_max_attempts     = local.pipeline_retry.max_attempts
    retry_backoff_rate     = local.pipeline_retry.backoff_rate
    max_reruns             = local.pipeline_reruns
  })
}

resource "aws_cloudwatch_log_group" "pipeline" {
  name              = "${local.log_group_prefix}/production/pipeline"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.jobs.arn
}

data "aws_iam_policy_document" "sfn_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:states:${local.region}:${local.account_id}:stateMachine:${local.pipeline_name}"]
    }
  }
}

data "aws_iam_policy_document" "pipeline" {
  statement {
    sid       = "RunPipelineTasks"
    actions   = ["ecs:RunTask"]
    resources = flatten([for key in local.pipeline_jobs : [aws_ecs_task_definition.job[key].arn_without_revision, "${aws_ecs_task_definition.job[key].arn_without_revision}:*"]])

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.jobs.arn]
    }
  }

  statement {
    sid       = "StopAndDescribeTasks"
    actions   = ["ecs:StopTask", "ecs:DescribeTasks"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task/${aws_ecs_cluster.jobs.name}/*"]
  }

  statement {
    sid     = "PassTaskRoles"
    actions = ["iam:PassRole"]
    resources = concat(
      [for key in local.pipeline_jobs : aws_iam_role.execution[key].arn],
      [for key in local.pipeline_jobs : aws_iam_role.task[key].arn if contains(keys(local.scratch_jobs), key)],
    )

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "ManageTaskEventRule"
    actions   = ["events:PutTargets", "events:PutRule", "events:DescribeRule"]
    resources = ["arn:aws:events:${local.region}:${local.account_id}:rule/StepFunctionsGetEventsForECSTaskRule"]
  }

  statement {
    sid = "DeliverLogs"
    actions = [
      "logs:CreateLogDelivery",
      "logs:CreateLogStream",
      "logs:GetLogDelivery",
      "logs:UpdateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:ListLogDeliveries",
      "logs:PutLogEvents",
      "logs:PutResourcePolicy",
      "logs:DescribeResourcePolicies",
      "logs:DescribeLogGroups",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role" "pipeline" {
  name               = "randomify-production-pipeline"
  assume_role_policy = data.aws_iam_policy_document.sfn_trust.json
}

resource "aws_iam_role_policy" "pipeline" {
  name   = "run-pipeline-tasks"
  role   = aws_iam_role.pipeline.id
  policy = data.aws_iam_policy_document.pipeline.json
}

resource "aws_sfn_state_machine" "pipeline" {
  name       = local.pipeline_name
  role_arn   = aws_iam_role.pipeline.arn
  type       = "STANDARD"
  definition = local.pipeline_definition

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.pipeline.arn}:*"
    include_execution_data = false
    level                  = "ERROR"
  }

  depends_on = [aws_iam_role_policy.pipeline]
}
