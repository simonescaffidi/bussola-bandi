-- Fonti lette da un lettore esterno (computer con connessione italiana e browser vero).
ALTER TABLE fonti ADD COLUMN IF NOT EXISTS esterno_at timestamptz;
