data "archive_file" "watchdog" {
  type        = "zip"
  source_dir  = "${path.module}/lambda/watchdog"
  output_path = "${path.module}/.build/watchdog.zip"
  excludes    = ["*.test.mjs"]
}

resource "aws_cloudwatch_log_group" "watchdog" {
  name              = "${local.log_group_prefix}/watchdog"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.jobs.arn
}

data "aws_iam_policy_document" "watchdog" {
  statement {
    sid       = "ListTasks"
    actions   = ["ecs:ListTasks"]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.jobs.arn]
    }
  }

  statement {
    sid       = "InspectAndStopTasks"
    actions   = ["ecs:DescribeTasks", "ecs:StopTask"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task/${aws_ecs_cluster.jobs.name}/*"]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.watchdog.arn}:*"]
  }
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "watchdog" {
  name               = "randomify-watchdog"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

resource "aws_iam_role_policy" "watchdog" {
  name   = "stop-overdue-tasks"
  role   = aws_iam_role.watchdog.id
  policy = data.aws_iam_policy_document.watchdog.json
}

resource "aws_lambda_function" "watchdog" {
  function_name    = "randomify-watchdog"
  role             = aws_iam_role.watchdog.arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  timeout          = 60
  memory_size      = 128
  filename         = data.archive_file.watchdog.output_path
  source_code_hash = data.archive_file.watchdog.output_base64sha256

  environment {
    variables = {
      CLUSTER = aws_ecs_cluster.jobs.name
      CAPS    = jsonencode({ for key, job in local.jobs : "randomify-${key}" => job.cap_seconds })
    }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.watchdog.name
  }

  depends_on = [aws_iam_role_policy.watchdog]
}

data "aws_iam_policy_document" "scheduler_watchdog" {
  statement {
    sid       = "InvokeWatchdog"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.watchdog.arn]
  }

  statement {
    sid       = "DeadLetter"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.dlq["watchdog"].arn]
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

resource "aws_iam_role" "scheduler_watchdog" {
  name               = "randomify-watchdog-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust["watchdog"].json
}

resource "aws_iam_role_policy" "scheduler_watchdog" {
  name   = "invoke-watchdog"
  role   = aws_iam_role.scheduler_watchdog.id
  policy = data.aws_iam_policy_document.scheduler_watchdog.json
}

resource "aws_scheduler_schedule" "watchdog" {
  name                = "randomify-watchdog"
  group_name          = aws_scheduler_schedule_group.this["watchdog"].name
  schedule_expression = "rate(15 minutes)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.watchdog.arn
    role_arn = aws_iam_role.scheduler_watchdog.arn

    dead_letter_config {
      arn = aws_sqs_queue.dlq["watchdog"].arn
    }

    retry_policy {
      maximum_event_age_in_seconds = 600
      maximum_retry_attempts       = 2
    }
  }
}
