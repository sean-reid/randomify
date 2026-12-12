resource "aws_ecs_cluster" "jobs" {
  name = "randomify-jobs"

  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}
