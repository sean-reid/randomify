output "ecr_repository_url" {
  value = aws_ecr_repository.pipeline.repository_url
}

output "cluster_arn" {
  value = aws_ecs_cluster.jobs.arn
}

output "subnet_ids" {
  value = aws_subnet.public[*].id
}

output "security_group_id" {
  value = aws_security_group.jobs.id
}

output "execution_role_arns" {
  value = { for key, role in aws_iam_role.execution : key => role.arn }
}

output "log_group_names" {
  value = { for key, group in aws_cloudwatch_log_group.job : key => group.name }
}

output "secret_parameter_names" {
  value = [for secret in aws_ssm_parameter.secret : secret.name]
}

output "task_definition_arns" {
  value = { for key, task in aws_ecs_task_definition.job : key => task.arn }
}

output "schedule_states" {
  value = merge(
    { for key, schedule in aws_scheduler_schedule.job : key => schedule.state },
    { "production-refresh" = aws_scheduler_schedule.pipeline.state },
  )
}

output "pipeline_arn" {
  value = aws_sfn_state_machine.pipeline.arn
}

output "github_push_role_arn" {
  value = aws_iam_role.github_push.arn
}

output "github_migrate_role_arns" {
  value = { for key, role in aws_iam_role.github_migrate : key => role.arn }
}

output "migrate_families" {
  value = { for key, migrate in local.migrate : key => migrate.family }
}

output "migrate_parameter_names" {
  value = { for key, parameter in aws_ssm_parameter.migrate_url : key => parameter.name }
}
