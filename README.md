# ANTON Lernstand für Home Assistant

[![Home Assistant Add-on](https://img.shields.io/badge/Home%20Assistant-Add--on-41BDF5.svg)](https://www.home-assistant.io/addons/)
[![Version](https://img.shields.io/github/v/release/wuschel1337/anton-lernstand?label=Version)](https://github.com/wuschel1337/anton-lernstand/releases)
[![CI](https://github.com/wuschel1337/anton-lernstand/actions/workflows/ci.yml/badge.svg)](https://github.com/wuschel1337/anton-lernstand/actions/workflows/ci.yml)
[![Lizenz: MIT](https://img.shields.io/badge/Lizenz-MIT-green.svg)](LICENSE)

Add-on, das den Lernfortschritt aus der ANTON-App als Sensoren in Home Assistant bereitstellt: Lernzeit, Level, Trefferquote, Lernserie und Themen zum Wiederholen. Es liest nur und ändert nichts im ANTON-Konto.

## Funktionen

- Ein Gerät pro Kind mit Sensoren für heute, die Woche und die Vorwoche
- Trefferquote je Fach und Themen, die wiederholt werden sollten
- Lernserie, Tage ohne Lernen und Verlauf der letzten 14 Tage
- Schont das Konto: Anmeldung wird wiederverwendet, bei einem Captcha pausiert das Add-on
- Knopf „Jetzt abrufen“ für einen einzelnen Abruf

## Voraussetzungen

- Home Assistant OS oder Home Assistant Supervised. Add-ons gibt es nur dort, nicht bei einer Installation per Docker-Container oder Python.
- Ein MQTT-Broker, am einfachsten das offizielle Mosquitto-Add-on, und die MQTT-Integration in Home Assistant. Beides lässt sich in wenigen Minuten einrichten, siehe [MQTT-Integration](https://www.home-assistant.io/integrations/mqtt/).
- Der 8-stellige Login-Code aus der ANTON-App (vom Kind oder vom Eltern-Konto mit Familiengruppe)
- Einmalig ein PC mit Browser, um die Geräte-ID auszulesen (Anleitung in der Dokumentation)

## Installation

[![Add-on-Repository hinzufügen](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fwuschel1337%2Fanton-lernstand)

1. Auf den Button klicken oder in Home Assistant *Einstellungen → Add-ons → Add-on Store → ⋮ → Repositories* öffnen und `https://github.com/wuschel1337/anton-lernstand` hinzufügen.
2. *ANTON Lernstand* installieren.
3. Login-Code und Geräte-ID eintragen (siehe unten) und das Add-on starten.

## Einrichtung

| Option | Bedeutung |
|---|---|
| Login-Code | 8-stelliger Code aus der ANTON-App, vom Kinder-Konto oder vom Eltern-Konto mit Familiengruppe |
| Geräte-ID | dringend empfohlen, sonst droht ein Captcha (siehe Dokumentation) |
| Gruppe | nur nötig, wenn das Eltern-Konto in mehreren Gruppen ist |
| Abrufintervall | Minuten zwischen zwei Abrufen, Standard 60 |
| Zeitraum Aktivität | Tage für aktive Tage und Lücken, Standard 90 |
| Diagnose | protokolliert beim Start die einzelnen Schritte, ohne Code und Namen |

Die ausführliche Anleitung mit allen Sensoren steht in der [Dokumentation](anton_lernstand/DOCS.md). Sie ist auch im Add-on unter dem Reiter *Dokumentation* zu finden.

## Nutzung

Nach dem Start erscheint pro Kind ein Gerät „ANTON <Name>“ unter *Einstellungen → Geräte & Dienste → MQTT*. Die Sensoren lassen sich wie alle anderen in Dashboards und Automationen verwenden, zum Beispiel „Lernzeit heute“ oder „Tage ohne Lernen“ für eine Erinnerung.

## Probleme

- **Status `captcha` oder `gesperrt`:** ANTON verlangt eine Bestätigung. Das Add-on pausiert die Anmeldung für einige Stunden. Eine eigene Geräte-ID verhindert das meistens.
- **Keine Sensoren:** Läuft der MQTT-Broker und ist die MQTT-Integration eingerichtet?

## Hinweise

Nutzt die inoffizielle Bibliothek [udondan/anton](https://github.com/udondan/anton) (MIT). Die Schnittstelle von ANTON ist nicht öffentlich und kann sich jederzeit ändern. Privates Projekt ohne Verbindung zur solocode GmbH, dem Anbieter von ANTON. Lizenz: MIT.
