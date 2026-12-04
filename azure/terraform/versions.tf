terraform {
  required_version = ">= 1.5"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 5.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = ">= 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6"
    }
  }
}

provider "azurerm" {
  subscription_id = var.subscription_id

  features {
    storage {
      # The storage account refuses public traffic, so Terraform cannot reach
      # its data plane from outside the VNet. Tell the provider not to try.
      data_plane_available = false
    }
  }
}

# Only used when create_conditional_access is true.
provider "azuread" {}
