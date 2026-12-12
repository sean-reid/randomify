resource "aws_ecs_cluster_capacity_providers" "jobs" {
  cluster_name       = aws_ecs_cluster.jobs.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]
}

resource "aws_ecs_task_definition" "job" {
  for_each = local.jobs

  family                   = "randomify-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution[each.key].arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  ephemeral_storage {
    size_in_gib = each.value.storage
  }

  volume {
    name = "tmp"
  }

  dynamic "volume" {
    for_each = each.value.scratch ? ["scratch"] : []

    content {
      name = volume.value
    }
  }

  container_definitions = jsonencode([{
    name                   = "job"
    image                  = "${aws_ecr_repository.pipeline.repository_url}@${var.image_digest}"
    command                = ["dist/run/job.js", each.value.job]
    essential              = true
    user                   = "65532"
    readonlyRootFilesystem = true
    stopTimeout            = 120
    portMappings           = []
    systemControls         = []
    volumesFrom            = []

    linuxParameters = {
      capabilities       = { add = [], drop = ["ALL"] }
      initProcessEnabled = true
    }

    mountPoints = concat(
      [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }],
      each.value.scratch ? [{ sourceVolume = "scratch", containerPath = "/scratch", readOnly = false }] : [],
    )

    environment = [
      for name, value in merge(each.value.env, { MAX_RUNTIME_SECONDS = tostring(each.value.cap_seconds) }) :
      { name = name, value = value }
    ]

    secrets = [
      for name, variable in {
        "database-url"    = "DATABASE_URL"
        "healthcheck-url" = "HEALTHCHECK_URL"
        "ntfy-topic"      = "NTFY_TOPIC"
      } :
      { name = variable, valueFrom = aws_ssm_parameter.secret["${each.key}/${name}"].arn }
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.job[each.key].name
        "awslogs-region"        = local.region
        "awslogs-stream-prefix" = each.value.job
      }
    }
  }])
}
