locals {
  # One schema migration task per environment. These stay out of local.jobs, so they get no
  # schedule, no watchdog cap and no enabled_jobs key.
  environments = ["dev", "staging", "production"]

  migrate = {
    for environment in local.environments : environment => {
      family    = "randomify-${environment}-migrate"
      cpu       = 256
      memory    = 1024
      log_group = "${local.log_group_prefix}/${environment}/migrate"
      url_param = "/randomify/${environment}/owner/database-url"
    }
  }
}

resource "aws_ssm_parameter" "migrate_url" {
  for_each = local.migrate

  name   = each.value.url_param
  type   = "SecureString"
  key_id = aws_kms_key.jobs.arn
  value  = "set-out-of-band"

  lifecycle {
    ignore_changes = [value, key_id]
  }
}

resource "aws_cloudwatch_log_group" "migrate" {
  for_each = local.migrate

  name              = each.value.log_group
  retention_in_days = 30
  kms_key_id        = aws_kms_key.jobs.arn
}

data "aws_iam_policy_document" "migrate_execution" {
  for_each = local.migrate

  statement {
    sid       = "EcrToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "PullImages"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
    ]
    resources = [aws_ecr_repository.pipeline.arn]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.migrate[each.key].arn}:*"]
  }

  statement {
    sid       = "ReadSecrets"
    actions   = ["ssm:GetParameters"]
    resources = [aws_ssm_parameter.migrate_url[each.key].arn]
  }

  statement {
    sid       = "DecryptSecrets"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.jobs.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "migrate_execution" {
  for_each = local.migrate

  name               = "${each.value.family}-execution"
  assume_role_policy = data.aws_iam_policy_document.task_trust.json
}

resource "aws_iam_role_policy" "migrate_execution" {
  for_each = local.migrate

  name   = "execution"
  role   = aws_iam_role.migrate_execution[each.key].id
  policy = data.aws_iam_policy_document.migrate_execution[each.key].json
}

resource "aws_iam_role" "migrate_task" {
  for_each = local.migrate

  name               = "${each.value.family}-task"
  assume_role_policy = data.aws_iam_policy_document.task_trust.json
}

resource "aws_ecs_task_definition" "migrate" {
  for_each = local.migrate

  family                   = each.value.family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.migrate_execution[each.key].arn
  task_role_arn            = aws_iam_role.migrate_task[each.key].arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  ephemeral_storage {
    size_in_gib = 21
  }

  volume {
    name = "tmp"
  }

  container_definitions = jsonencode([{
    name                   = "migrate"
    image                  = "${aws_ecr_repository.pipeline.repository_url}@${var.image_digest}"
    command                = ["dist/run/migrate.js"]
    essential              = true
    user                   = "65532"
    readonlyRootFilesystem = true
    stopTimeout            = 120
    memory                 = each.value.memory
    portMappings           = []
    systemControls         = []
    volumesFrom            = []
    environment            = []

    linuxParameters = {
      capabilities       = { add = [], drop = ["ALL"] }
      initProcessEnabled = true
    }

    mountPoints = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]

    secrets = [{ name = "DATABASE_URL", valueFrom = aws_ssm_parameter.migrate_url[each.key].arn }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.migrate[each.key].name
        "awslogs-region"        = local.region
        "awslogs-stream-prefix" = "migrate"
      }
    }
  }])

  # The deploy workflow registers newer revisions with the image it just pushed.
  lifecycle {
    ignore_changes = [container_definitions]
  }
}
