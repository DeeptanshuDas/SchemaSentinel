CREATE TABLE users (
  id integer PRIMARY KEY,
  username text,
  email text,
  phone text,
  protected_note text
);
CREATE TABLE orders (id integer PRIMARY KEY, user_id integer, amount numeric(12, 2));
CREATE VIEW contact_names AS SELECT username FROM users;
