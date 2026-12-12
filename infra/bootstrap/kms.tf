data "aws_caller_identity" "current" {}

resource "aws_kms_key" "state" {
  description             = "randomify OpenTofu state"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "state" {
  name          = "alias/randomify-tfstate"
  target_key_id = aws_kms_key.state.key_id
}
