locals {
  github_repo = "sean-reid/randomify"
}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "github_trust" {
  for_each = merge(
    { push = "ref:refs/heads/dev" },
    { for environment in local.environments : "migrate-${environment}" => "environment:${environment}" },
  )

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${local.github_repo}:${each.value}"]
    }
  }
}

resource "aws_iam_role" "github_push" {
  name               = "randomify-github-push"
  assume_role_policy = data.aws_iam_policy_document.github_trust["push"].json
}

data "aws_iam_policy_document" "github_push" {
  statement {
    sid       = "EcrToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "PushImages"
    actions = [
      "ecr:DescribeImages",
      "ecr:BatchCheckLayerAvailability",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
    ]
    resources = [aws_ecr_repository.pipeline.arn]
  }
}

resource "aws_iam_role_policy" "github_push" {
  name   = "push"
  role   = aws_iam_role.github_push.id
  policy = data.aws_iam_policy_document.github_push.json
}

resource "aws_iam_role" "github_migrate" {
  for_each = local.migrate

  name               = "randomify-github-migrate-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.github_trust["migrate-${each.key}"].json
}

data "aws_iam_policy_document" "github_migrate" {
  for_each = local.migrate

  # These two actions do not support resource scoping; the PassRole statement bounds them.
  statement {
    sid       = "TaskDefinitions"
    actions   = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"]
    resources = ["*"]
  }

  statement {
    sid       = "RunMigrate"
    actions   = ["ecs:RunTask"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task-definition/${each.value.family}:*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.jobs.arn]
    }
  }

  dynamic "statement" {
    for_each = { for key, job in local.jobs : key => job if job.environment == each.key && job.job == "load" }

    content {
      sid       = "RunLoad"
      actions   = ["ecs:RunTask"]
      resources = ["${local.job_family_arns[statement.key]}:*"]

      condition {
        test     = "ArnEquals"
        variable = "ecs:cluster"
        values   = [aws_ecs_cluster.jobs.arn]
      }
    }
  }

  dynamic "statement" {
    for_each = { for key, job in local.jobs : key => job if job.environment == each.key && job.job == "load" }

    content {
      sid       = "ReadLoadLog"
      actions   = ["logs:GetLogEvents"]
      resources = ["${aws_cloudwatch_log_group.job[statement.key].arn}:*"]
    }
  }

  statement {
    sid       = "DescribeMigrate"
    actions   = ["ecs:DescribeTasks", "ecs:StopTask"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task/${aws_ecs_cluster.jobs.name}/*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.jobs.arn]
    }
  }

  statement {
    sid       = "ReadMigrateLog"
    actions   = ["logs:GetLogEvents"]
    resources = ["${aws_cloudwatch_log_group.migrate[each.key].arn}:*"]
  }

  statement {
    sid       = "PassTaskRoles"
    actions   = ["iam:PassRole"]
    resources = local.deploy_task_roles[each.key]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "ReadRevisionTags"
    actions   = ["ecs:ListTagsForResource"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task-definition/randomify-${each.key}-*"]
  }

  statement {
    sid       = "TagRevisions"
    actions   = ["ecs:TagResource"]
    resources = ["arn:aws:ecs:${local.region}:${local.account_id}:task-definition/randomify-${each.key}-*"]

    condition {
      test     = "StringEquals"
      variable = "ecs:CreateAction"
      values   = ["RegisterTaskDefinition"]
    }
  }

  statement {
    sid       = "ReadJobFamilies"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.job_families[each.key].arn]
  }

  statement {
    sid       = "RecordJobImage"
    actions   = ["ssm:PutParameter"]
    resources = [aws_ssm_parameter.pipeline_image[each.key].arn]
  }
}

resource "aws_iam_role_policy" "github_migrate" {
  for_each = local.migrate

  name   = "migrate"
  role   = aws_iam_role.github_migrate[each.key].id
  policy = data.aws_iam_policy_document.github_migrate[each.key].json
}

locals {
  # Every role a deploy hands to ECS: its migrate task's and each of its environment's jobs'.
  deploy_task_roles = {
    for environment in local.environments : environment => concat(
      [aws_iam_role.migrate_execution[environment].arn, aws_iam_role.migrate_task[environment].arn],
      [for key, job in local.jobs : aws_iam_role.execution[key].arn if job.environment == environment],
      [for key, job in local.scratch_jobs : aws_iam_role.task[key].arn if job.environment == environment],
    )
  }
}
