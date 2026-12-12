locals {
  # Root sign-ins and IAM calls reach EventBridge in this region only.
  global_region = "us-east-1"

  global_event_patterns = {
    root-signin = {
      source        = ["aws.signin"]
      "detail-type" = ["AWS Console Sign In via CloudTrail"]
      account       = [local.account_id]
      detail = {
        eventName    = ["ConsoleLogin"]
        userIdentity = { type = ["Root"] }
      }
    }

    iam-change = {
      source        = ["aws.iam"]
      "detail-type" = local.cloudtrail_detail_types
      account       = [local.account_id]
      detail = {
        eventSource = ["iam.amazonaws.com"]
        eventName = [
          { prefix = "Create" },
          { prefix = "Delete" },
          { prefix = "Attach" },
          { prefix = "Detach" },
          { prefix = "Put" },
          { prefix = "Update" },
          { prefix = "Add" },
          { prefix = "Remove" },
          { prefix = "Enable" },
          { prefix = "Deactivate" },
          { prefix = "Resync" },
          { prefix = "Set" },
          { prefix = "Upload" },
          { prefix = "Change" },
        ]
      }
    }
  }

  west_default_bus_arn = "arn:aws:events:${local.region}:${local.account_id}:event-bus/default"
}

resource "aws_cloudwatch_event_rule" "forward" {
  provider = aws.us_east_1
  for_each = local.global_event_patterns

  name          = "randomify-forward-${each.key}"
  description   = "Forward ${each.key} events to the ${local.region} default bus"
  event_pattern = jsonencode(each.value)
}

data "aws_iam_policy_document" "forward_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [for rule in aws_cloudwatch_event_rule.forward : rule.arn]
    }
  }
}

data "aws_iam_policy_document" "forward" {
  statement {
    sid       = "PutEventsToWestBus"
    actions   = ["events:PutEvents"]
    resources = [local.west_default_bus_arn]
  }
}

resource "aws_iam_role" "forward" {
  name               = "randomify-event-forwarder"
  assume_role_policy = data.aws_iam_policy_document.forward_trust.json
}

resource "aws_iam_role_policy" "forward" {
  name   = "put-events"
  role   = aws_iam_role.forward.id
  policy = data.aws_iam_policy_document.forward.json
}

resource "aws_cloudwatch_event_target" "forward" {
  provider = aws.us_east_1
  for_each = local.global_event_patterns

  rule     = aws_cloudwatch_event_rule.forward[each.key].name
  arn      = local.west_default_bus_arn
  role_arn = aws_iam_role.forward.arn
}
