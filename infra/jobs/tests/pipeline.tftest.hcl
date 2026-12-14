mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-west-2:111122223333:topic"
    }
  }

  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-west-2:111122223333:queue"
    }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-west-2:111122223333:key/k"
    }
  }

  mock_resource "aws_ecs_cluster" {
    defaults = {
      arn = "arn:aws:ecs:us-west-2:111122223333:cluster/randomify-jobs"
    }
  }

  mock_resource "aws_ecr_repository" {
    defaults = {
      arn = "arn:aws:ecr:us-west-2:111122223333:repository/r"
    }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-west-2:111122223333:log-group:g"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam:us-west-2:111122223333:role/r"
    }
  }

  mock_resource "aws_lambda_function" {
    defaults = {
      arn = "arn:aws:lambda:us-west-2:111122223333:function:f"
    }
  }

  mock_resource "aws_scheduler_schedule_group" {
    defaults = {
      arn = "arn:aws:scheduler:us-west-2:111122223333:schedule-group/g"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      arn = "arn:aws:s3:::bucket"
    }
  }

  mock_resource "aws_ssm_parameter" {
    defaults = {
      arn = "arn:aws:ssm:us-west-2:111122223333:parameter/p"
    }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = {
      arn                  = "arn:aws:ecs:us-west-2:111122223333:task-definition/family:1"
      arn_without_revision = "arn:aws:ecs:us-west-2:111122223333:task-definition/family"
    }
  }

  mock_resource "aws_sfn_state_machine" {
    defaults = {
      arn = "arn:aws:states:us-west-2:111122223333:stateMachine:m"
    }
  }

  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-west-2a", "us-west-2b", "us-west-2c"]
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}
mock_provider "aws" {
  alias = "us_east_1"
}
mock_provider "archive" {}

variables {
  alert_email  = "alerts@example.com"
  image_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
}

run "pipeline_definition" {
  command = plan

  assert {
    condition = alltrue([
      for key, state in {
        production-refresh = "RunRefresh"
        production-resolve = "RunResolve"
        production-weights = "RunWeights"
        production-thumbs  = "RunThumbs"
      } :
      jsondecode(local.pipeline_definition).States[state].TimeoutSeconds == local.jobs[key].cap_seconds + 900
    ])
    error_message = "a task state timeout is not its cap plus 15 minutes"
  }

  assert {
    condition = alltrue([
      for key, state in {
        production-refresh = "RunRefresh"
        production-resolve = "RunResolve"
        production-weights = "RunWeights"
        production-thumbs  = "RunThumbs"
      } :
      jsondecode(local.pipeline_definition).States[state].Arguments.TaskDefinition == "arn:aws:ecs:us-west-2:${local.account_id}:task-definition/randomify-${key}"
    ])
    error_message = "a task state must run its job's latest revision, by family"
  }

  assert {
    condition = [
      for state in ["RunRefresh", "RunResolve", "RunWeights", "RunThumbs"] :
      jsondecode(local.pipeline_definition).States[state].Arguments.CapacityProviderStrategy[0].CapacityProvider
    ] == ["FARGATE", "FARGATE_SPOT", "FARGATE_SPOT", "FARGATE_SPOT"]
    error_message = "refresh must run on FARGATE and the rest on FARGATE_SPOT"
  }

  assert {
    condition     = [for key in ["production-refresh", "production-resolve", "production-weights", "production-thumbs"] : local.jobs[key].spot] == [false, true, true, true]
    error_message = "the jobs map no longer matches the capacity providers the pipeline expects"
  }

  assert {
    condition = jsondecode(local.pipeline_definition).TimeoutSeconds == sum([
      for key, runs in { production-refresh = 1, production-resolve = 3, production-weights = 3, production-thumbs = 3 } :
      runs * ((local.jobs[key].cap_seconds + 900) * 4 + 30 + 60 + 120)
    ])
    error_message = "the execution timeout is not the worst case of every attempt and rerun"
  }
}

run "task_image_pulls" {
  command = plan

  assert {
    condition = alltrue([
      for document in concat(values(data.aws_iam_policy_document.execution), values(data.aws_iam_policy_document.migrate_execution)) :
      contains(
        flatten([for statement in document.statement : statement.resources if statement.sid == "PullImages"]),
        "arn:aws:ecr:us-west-2:733349766148:repository/aws-guardduty-agent-fargate",
      )
    ])
    error_message = "an execution role cannot pull the GuardDuty agent sidecar"
  }
}


run "job_image" {
  command = plan

  assert {
    condition = alltrue([
      for key, task in aws_ecs_task_definition.job :
      jsondecode(task.container_definitions)[0].image == aws_ssm_parameter.pipeline_image[local.jobs[key].environment].insecure_value
    ])
    error_message = "a job must run the image its environment's deploy recorded"
  }

  assert {
    condition = alltrue([
      for environment, task in aws_ecs_task_definition.migrate :
      jsondecode(task.container_definitions)[0].image == aws_ssm_parameter.pipeline_image[environment].insecure_value
    ])
    error_message = "a migrate task must run the image its environment's deploy recorded"
  }

  assert {
    condition     = aws_ssm_parameter.job_families["production"].insecure_value == "randomify-production-refresh,randomify-production-resolve,randomify-production-thumbs,randomify-production-weights"
    error_message = "the production job families are not the four production jobs"
  }

  assert {
    condition     = aws_ssm_parameter.job_families["dev"].insecure_value == "randomify-dev-load"
    error_message = "the dev job families are not the dev load"
  }

  assert {
    condition     = aws_ssm_parameter.job_families["staging"].insecure_value == "randomify-staging-load"
    error_message = "the staging job families are not the staging load"
  }

  assert {
    condition     = { for environment, roles in local.deploy_task_roles : environment => length(roles) } == { dev = 4, staging = 4, production = 7 }
    error_message = "a deploy role cannot pass every role its environment's migrate and job tasks use"
  }

  assert {
    condition = alltrue([
      for schedule in aws_scheduler_schedule.job :
      !can(regex(":[0-9]+$", schedule.target[0].ecs_parameters[0].task_definition_arn))
    ])
    error_message = "a schedule pins a task definition revision, so a deploy's new revision would never run"
  }
}

run "load_check" {
  command = plan

  assert {
    condition = jsonencode({
      for environment, document in data.aws_iam_policy_document.github_migrate : environment => sort(
        flatten([for statement in document.statement : statement.resources if statement.sid == "RunLoad"])
      )
      }) == jsonencode({
      dev        = ["${local.job_family_arns["dev-load"]}:*"]
      staging    = ["${local.job_family_arns["staging-load"]}:*"]
      production = []
    })
    error_message = "a deploy role cannot run exactly its own environment's load"
  }

  assert {
    condition = jsonencode({
      for environment, document in data.aws_iam_policy_document.github_migrate : environment => sort(
        flatten([for statement in document.statement : statement.resources if statement.sid == "ReadLoadLog"])
      )
      }) == jsonencode({
      dev        = ["${aws_cloudwatch_log_group.job["dev-load"].arn}:*"]
      staging    = ["${aws_cloudwatch_log_group.job["staging-load"].arn}:*"]
      production = []
    })
    error_message = "a deploy role cannot read exactly its own environment's load log"
  }
}
