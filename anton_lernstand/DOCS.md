# ANTON Lernstand

Liest den Lernfortschritt aus [anton.app](https://anton.app) und stellt ihn per MQTT als Sensoren bereit. Das Add-on liest nur. Es weist keine Lektionen zu und ändert nichts im Konto.

## Voraussetzungen

- MQTT-Broker (z. B. das Mosquitto-Add-on) und die MQTT-Integration in Home Assistant
- 8-stelliger Login-Code aus der ANTON-App:
  - Code des Kinder-Kontos, dann wird ein Kind gelesen
  - Code des Eltern-Kontos mit Familiengruppe, dann alle Kinder der Gruppe

## Geräte-ID einrichten

ANTON zählt Anmeldungen pro Gerät und verlangt nach zu vielen ein Captcha. Ohne eigene Geräte-ID nutzt das Add-on die eingebaute ID der Bibliothek. Die teilen sich alle Installationen, deshalb kann sie jederzeit gesperrt sein.

So kommst du einmalig am PC an eine eigene ID:

1. [anton.app](https://anton.app) im Browser öffnen und dort einmal mit dem Login-Code anmelden.
2. Mit F12 die Entwicklertools öffnen, dann *Application* (Chrome, Edge) bzw. *Web-Speicher* (Firefox) → *Local Storage* → `https://anton.app`.
3. Den Wert von `deviceLogId` kopieren. Er sieht so aus: `D-XXXX-…`.
4. In der Add-on-Konfiguration als Geräte-ID eintragen und das Add-on neu starten.

Ausgedachte IDs lehnt ANTON ab. Die ID bitte nicht wechseln, um ein Captcha loszuwerden. Eine feste eigene ID reicht.

## Sensoren

Pro Kind entsteht ein Gerät „ANTON <Name>“.

| Sensor | Einheit |
|---|---|
| Lernzeit heute / Woche | min |
| Level heute / Woche | |
| Sterne Woche (Attribut `max`) | |
| Trefferquote Woche | % |
| Trefferquote je Fach (Attribute u. a. `trend`, `level_gesamt`) | % |
| Lernserie (Attribut `laengste_serie`) | Tage |
| Aktive Tage im Zeitraum (Attribut `luecken`) | Tage |
| Zuletzt gelernt | Datum |
| Tage ohne Lernen | Tage |
| Lernzeit / Level / Trefferquote Vorwoche | min / – / % |
| Entwicklung: besser, gleich, schlechter oder zu wenig Daten | |
| Themen zum Wiederholen (Attribut `themen`) | Anzahl |
| Verlauf 14 Tage (Attribut `tage`) | min |

Dazu kommt `sensor.anton_abruf` mit dem Ergebnis des letzten Abrufs: `ok`, `fehler`, `captcha` oder `gesperrt`. Während einer Pause steht im Attribut `pause_bis`, wann es weitergeht; sonst ist es leer.

## Anmeldung und Captcha

- Nach der ersten Anmeldung wird das Anmelde-Token gespeichert und weiterverwendet. Neu angemeldet wird nur, wenn ANTON es ablehnt. Der Login-Code selbst wird nicht gespeichert.
- Verlangt ANTON ein Captcha oder sperrt die Adresse, pausiert das Add-on alle Anmeldungen: erst 6, dann 12, dann 24 Stunden. Die Pause übersteht auch Neustarts.
- Oft hilft es, sich einmal ganz normal in der ANTON-App anzumelden.

## Knopf „ANTON Jetzt abrufen“

Löst genau einen Abruf aus, auch während einer Pause. Verlangt ANTON dabei weiter ein Captcha, beginnt die nächste, längere Pause. Gedacht zum Testen, nicht für regelmäßige Automationen.

## Bekannte Einschränkungen

- Der Eltern-Modus kann fehlschlagen, bis die Bibliothek die neue Anmeldung von ANTON unterstützt. Der Kind-Modus ist nicht betroffen.
- Die Bibliothek rechnet Tagesgrenzen in UTC. Zwischen Mitternacht und 1 bis 2 Uhr kann ein Eintrag noch dem Vortag zugeordnet sein.
- Die Schnittstelle von ANTON ist inoffiziell und kann sich ohne Vorwarnung ändern.

Privates Projekt ohne Verbindung zur solocode GmbH, dem Anbieter von ANTON.
