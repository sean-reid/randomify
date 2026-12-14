# Deploys own the image each environment's jobs run: .github/scripts/roll-out-jobs.mjs registers
# the job families listed here with the release image, then writes it to pipeline_image.
resource "aws_ssm_parameter" "pipeline_image" {
  for_each = toset(local.environments)

  name           = "/randomify/${each.key}/pipeline-image"
  type           = "String"
  insecure_value = "${aws_ecr_repository.pipeline.repository_url}@${var.image_digest}"

  lifecycle {
    ignore_changes = [insecure_value]
  }
}

resource "aws_ssm_parameter" "job_families" {
  for_each = toset(local.environments)

  name = "/randomify/${each.key}/job-families"
  type = "StringList"
  insecure_value = join(",", [
    for key, task in aws_ecs_task_definition.job : task.family if local.jobs[key].environment == each.key
  ])
}
