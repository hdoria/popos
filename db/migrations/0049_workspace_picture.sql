-- Shared appearance belongs to the installation, independently of personal preferences.
-- Keep the revision when the picture is cleared so an earlier save cannot bring it back.
CREATE TABLE workspace_picture (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  picture text CHECK (length(picture) BETWEEN 1 AND 40000),
  revision bigint NOT NULL
);
