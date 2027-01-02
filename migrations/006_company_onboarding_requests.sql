CREATE TABLE IF NOT EXISTS company_onboarding_requests (
  company_id CHAR(36) PRIMARY KEY,
  requester_id CHAR(36) NOT NULL,
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  orchestrator_url VARCHAR(2048),
  credential_vault_url VARCHAR(2048),
  submitted_at DATETIME(3),
  approved_at DATETIME(3),
  approved_by CHAR(36),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (requester_id) REFERENCES users(id),
  FOREIGN KEY (approved_by) REFERENCES users(id)
);
