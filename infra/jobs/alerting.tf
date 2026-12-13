resource "aws_sns_topic" "alerts" {
  name              = "randomify-alerts"
  kms_master_key_id = aws_kms_key.jobs.arn
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

data "aws_iam_policy_document" "alerts_topic" {
  statement {
    sid = "AccountAdministration"
    actions = [
      "sns:AddPermission",
      "sns:DeleteTopic",
      "sns:GetTopicAttributes",
      "sns:ListSubscriptionsByTopic",
      "sns:Publish",
      "sns:RemovePermission",
      "sns:SetTopicAttributes",
      "sns:Subscribe",
    ]
    resources = [aws_sns_topic.alerts.arn]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid       = "PublishFromAlerts"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]

    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com", "cloudwatch.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts_topic.json
}

locals {
  cloudtrail_detail_types = ["AWS API Call via CloudTrail"]
  spot_reclaim_exit_code  = 75

  alert_rules = {
    task-stopped = {
      description = "A job task failed, failed to start, or a Spot reclaim went wrong"
      pattern = {
        source        = ["aws.ecs"]
        "detail-type" = ["ECS Task State Change"]
        detail = {
          clusterArn = [aws_ecs_cluster.jobs.arn]
          lastStatus = ["STOPPED"]
          "$or" = [
            {
              stopCode   = [{ "anything-but" = ["SpotInterruption"] }]
              containers = { exitCode = [{ "anything-but" = [0] }] }
            },
            { stopCode = ["TaskFailedToStart"] },
            {
              stopCode   = ["SpotInterruption"]
              containers = { exitCode = [{ "anything-but" = [0, local.spot_reclaim_exit_code] }] }
            },
          ]
        }
      }
      paths    = { group = "$.detail.group", code = "$.detail.stopCode", reason = "$.detail.stoppedReason" }
      template = "\"randomify task stopped: <group> (<code>). <reason>\""
    }

    pipeline-failed = {
      description = "The production pipeline execution failed, timed out or was aborted"
      pattern = {
        source        = ["aws.states"]
        "detail-type" = ["Step Functions Execution Status Change"]
        detail = {
          stateMachineArn = [aws_sfn_state_machine.pipeline.arn]
          status          = ["FAILED", "TIMED_OUT", "ABORTED"]
        }
      }
      paths    = { name = "$.detail.name", status = "$.detail.status" }
      template = "\"randomify pipeline execution <name> ended <status>\""
    }

    guardduty = {
      description = "GuardDuty finding with severity 4 or higher"
      pattern = {
        source        = ["aws.guardduty"]
        "detail-type" = ["GuardDuty Finding"]
        account       = [local.account_id]
        detail        = { severity = [{ numeric = [">=", 4] }] }
      }
      paths    = { type = "$.detail.type", severity = "$.detail.severity", title = "$.detail.title" }
      template = "\"GuardDuty finding, severity <severity>: <title> (<type>)\""
    }

    network-change = {
      description = "Security group, network ACL or route change"
      pattern = {
        source        = ["aws.ec2"]
        "detail-type" = local.cloudtrail_detail_types
        detail = {
          eventSource = ["ec2.amazonaws.com"]
          eventName = [
            { wildcard = "*SecurityGroup*" },
            { wildcard = "*NetworkAcl*" },
            { wildcard = "*Route*" },
          ]
        }
      }
      paths    = { event = "$.detail.eventName", who = "$.detail.userIdentity.arn", ip = "$.detail.sourceIPAddress" }
      template = "\"Network change <event> by <who> from <ip>\""
    }

    root-signin = {
      description = "Root console sign-in, forwarded from ${local.global_region}"
      pattern     = local.global_event_patterns["root-signin"]
      paths       = { result = "$.detail.responseElements.ConsoleLogin", who = "$.detail.userIdentity.arn", ip = "$.detail.sourceIPAddress", time = "$.time" }
      template    = "\"Root console sign-in (<result>) by <who> from <ip> at <time>\""
    }

    iam-change = {
      description = "IAM change, forwarded from ${local.global_region}"
      pattern     = local.global_event_patterns["iam-change"]
      paths       = { event = "$.detail.eventName", who = "$.detail.userIdentity.arn", ip = "$.detail.sourceIPAddress", time = "$.time" }
      template    = "\"IAM change <event> by <who> from <ip> at <time>\""
    }
  }
}

resource "aws_cloudwatch_event_rule" "alert" {
  for_each = local.alert_rules

  name          = "randomify-alert-${each.key}"
  description   = each.value.description
  event_pattern = jsonencode(each.value.pattern)
}

resource "aws_cloudwatch_event_target" "alert" {
  for_each = local.alert_rules

  rule = aws_cloudwatch_event_rule.alert[each.key].name
  arn  = aws_sns_topic.alerts.arn

  input_transformer {
    input_paths    = each.value.paths
    input_template = each.value.template
  }
}

resource "aws_cloudwatch_metric_alarm" "dlq" {
  for_each = aws_sqs_queue.dlq

  alarm_name          = "randomify-${each.key}-schedule-dlq"
  alarm_description   = "A schedule could not start ${each.key}"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "watchdog_errors" {
  alarm_name          = "randomify-watchdog-errors"
  alarm_description   = "The watchdog failed to sweep or stop a task"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.watchdog.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
