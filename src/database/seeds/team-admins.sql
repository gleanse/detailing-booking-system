-- demo admin accounts for team testing, password is 'password'
-- delete this file and reseed to remove them
insert into users (name, email, password, role, email_verified)
select v.name, v.email, '$2b$10$ow3xxDLv.wyTDcZ4hAhilOP1czcdPtIdYSU6x8HJqkonCtou9iKje', 'admin', true
from (values
  ('Emerald Tingson', 'emerald.admin@example.test'),
  ('Eurigene Pangcoy', 'eurigene.admin@example.test'),
  ('John Paul Solatre', 'johnpaul.admin@example.test'),
  ('Kim Pore', 'kim.admin@example.test'),
  ('Lovely Baquilar', 'lovely.admin@example.test'),
  ('Princes Bacani', 'princes.admin@example.test'),
  ('Mholer Balisacan', 'mholer.admin@example.test'),
  ('Peter Joel Caldit', 'peterjoel.admin@example.test'),
  ('R Jhay Junsay', 'rjhay.admin@example.test'),
  ('Romeo Arellano', 'romeo.admin@example.test'),
  ('Shaicylle Ogatia', 'shaicylle.admin@example.test')
) as v(name, email);