ALTER TABLE user ADD COLUMN allowed_models text DEFAULT '{"enabled":false,"models":{}}' NOT NULL;
