# Changelog

## 2027.01.1

- „ANTON Abruf“ hat das Attribut `pause_bis` jetzt immer, ohne Pause ist es leer. Prüfungen wie die von Spook melden es dadurch nicht mehr als fehlend.

## 2026.12.8

- Erkennt, wenn ANTON seine Schnittstelle ändert und Lernergebnisse fehlen oder anders aussehen. „ANTON Abruf“ meldet dann einen Fehler, statt stillschweigend alles auf 0 zu setzen.
- Nach einem Neustart von Home Assistant zeigt „ANTON Abruf“ das Ergebnis des letzten echten Abrufs

## 2026.12.7

Erste öffentliche Version.

- Sensoren für Lernzeit, Level, Sterne, Trefferquote (Woche, Vorwoche, je Fach), Lernserie und Verlauf
- Entwicklung im Wochenvergleich und Themen zum Wiederholen
- Kind-Modus mit gespeichertem Anmelde-Token, Eltern-Modus über die Familiengruppe
- Eigene Geräte-ID gegen Captchas, automatische Pause bei Captcha oder Sperre
- Knopf „Jetzt abrufen“ und Diagnose-Option
