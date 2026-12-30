CREATE TABLE IF NOT EXISTS companies (
  id CHAR(36) PRIMARY KEY,
  slug VARCHAR(100) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  description TEXT NOT NULL,
  logo MEDIUMTEXT NOT NULL,
  instructions TEXT NOT NULL,
  active BOOLEAN NOT NULL,
  settings JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS connector_mappings (
  company_id CHAR(36) PRIMARY KEY,
  tool VARCHAR(160) UNIQUE,
  status VARCHAR(24) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  object_id CHAR(36) NOT NULL,
  email VARCHAR(254) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  active BOOLEAN NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE (tenant_id, object_id)
);

CREATE TABLE IF NOT EXISTS memberships (
  company_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  role VARCHAR(24) NOT NULL,
  active BOOLEAN NOT NULL,
  email VARCHAR(254) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  jde_identity JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (company_id, user_id),
  KEY membership_user (user_id, active),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS classifications (
  company_id CHAR(36) NOT NULL,
  code VARCHAR(80) NOT NULL,
  label VARCHAR(160) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (company_id, code),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS membership_classifications (
  company_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  code VARCHAR(80) NOT NULL,
  PRIMARY KEY (company_id, user_id, code),
  FOREIGN KEY (company_id, user_id) REFERENCES memberships(company_id, user_id),
  FOREIGN KEY (company_id, code) REFERENCES classifications(company_id, code)
);

CREATE TABLE IF NOT EXISTS orchestrations (
  id CHAR(36) PRIMARY KEY,
  company_id CHAR(36) NOT NULL,
  tool_name VARCHAR(64) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  endpoint VARCHAR(160) NOT NULL,
  category VARCHAR(100) NOT NULL,
  operation VARCHAR(24) NOT NULL,
  active BOOLEAN NOT NULL,
  archived BOOLEAN NOT NULL,
  version INT NOT NULL,
  input_count INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE (company_id, id),
  UNIQUE (company_id, tool_name),
  KEY orchestration_scope (company_id, archived, active, category, updated_at),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS orchestration_versions (
  company_id CHAR(36) NOT NULL,
  orchestration_id CHAR(36) NOT NULL,
  version INT NOT NULL,
  config JSON NOT NULL,
  actor_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (company_id, orchestration_id, version),
  FOREIGN KEY (company_id, orchestration_id) REFERENCES orchestrations(company_id, id),
  FOREIGN KEY (actor_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS execution_logs (
  id CHAR(36) PRIMARY KEY,
  company_id CHAR(36) NOT NULL,
  user_id CHAR(36),
  conversation_id VARCHAR(160),
  orchestration_id CHAR(36) NOT NULL,
  version INT NOT NULL,
  endpoint VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL,
  started_at DATETIME(3) NOT NULL,
  completed_at DATETIME(3),
  duration_ms INT,
  request_details JSON,
  response_details JSON,
  error_details JSON,
  correlation_id VARCHAR(160),
  KEY execution_scope (company_id, started_at),
  KEY execution_user (company_id, user_id, started_at),
  FOREIGN KEY (company_id, orchestration_id, version) REFERENCES orchestration_versions(company_id, orchestration_id, version),
  FOREIGN KEY (company_id, user_id) REFERENCES memberships(company_id, user_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id CHAR(36) PRIMARY KEY,
  company_id CHAR(36),
  actor_id CHAR(36) NOT NULL,
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(32) NOT NULL,
  entity_id CHAR(36) NOT NULL,
  summary VARCHAR(255) NOT NULL,
  changes JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY audit_scope (company_id, created_at),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (actor_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS platform_settings (
  id INT PRIMARY KEY,
  settings JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
