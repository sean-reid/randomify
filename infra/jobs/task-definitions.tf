locals {
  # Built from the family name, which is known at plan time, so a new revision changes nothing
  # that names the family.
  job_family_arns = {
    for key, task in aws_ecs_task_definition.job :
    key => "arn:aws:ecs:${local.region}:${local.account_id}:task-definition/${task.family}"
  }
}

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
  task_role_arn            = each.value.scratch ? aws_iam_role.task[each.key].arn : null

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
    image                  = aws_ssm_parameter.pipeline_image[each.value.environment].insecure_value
    command                = ["dist/run/job.js", each.value.job]
    essential              = true
    memory                 = each.value.memory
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
      for name, value in merge(
        each.value.env,
        { MAX_RUNTIME_SECONDS = tostring(each.value.cap_seconds) },
        each.value.scratch ? {
          DUMP_CACHE_BUCKET   = aws_s3_bucket.dump_cache.id
          AWS_REGION          = local.region
          DUCKDB_MEMORY_LIMIT = "${floor(each.value.memory * 0.4)}MB"
        } : {},
      ) :
      { name = name, value = value }
    ]

    secrets = [
      for id, secret in local.job_secrets[each.key] :
      { name = secret.variable, valueFrom = aws_ssm_parameter.secret["${each.key}/${id}"].arn }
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
