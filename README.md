# Scoped Agent

Ein KI-Agent in der rechten Seitenleiste von Obsidian, der **nur die Notizen sieht, die du ausdrücklich freigibst**. Er liest, kommentiert, schlägt Änderungen vor oder bearbeitet direkt. Alles, was er tut, wird in der Notiz markiert. Kommentare, Pings, Vorschläge und sein Cursor stehen dabei nie in der Datei selbst.

## Funktionen

- **Sitzung pro Notiz:** Jede Sitzung gehört zu der Notiz, aus der du sie gestartet hast. Der Chat folgt der aktiven Notiz. Mit der Pinnadel bleibt er bei einer Notiz. Pro Notiz kann es mehrere Sitzungen geben, die du über die Verlaufsliste wechselst.
- **Freigabe beim ersten Senden:** Bevor die erste Nachricht rausgeht, fragt das Plugin, ob der Agent die Notiz *lesen & bearbeiten*, *nur lesen* oder gar nicht sehen darf.
- **Verlinkte Notizen auf Anfrage:** Der Agent sieht nur die Links in freigegebenen Notizen. Will er eine verlinkte Notiz öffnen, erscheint im Chat eine Anfrage, die du annimmst oder ablehnst. Abgelehnte Notizen fragt er nicht erneut an.
- **Freigaben verwalten:** Im Tab „Freigaben“ fügst du Notizen hinzu, stellst zwischen Lesen und Bearbeiten um oder entziehst den Zugriff. Beim Entziehen wird der Inhalt der Notiz auch aus dem bisherigen Verlauf entfernt.
- **Drei Modi:**
  - *Feedback*: Der Agent liest nur, kommentiert, pingt und zeigt.
  - *Vorschläge*: Änderungen erscheinen als Vorschläge im Text, die du mit ✓ oder ✕ annimmst bzw. ablehnst, einzeln oder alle auf einmal.
  - *Freizügig*: Änderungen werden sofort übernommen und farbig markiert. Du kannst sie behalten oder einzeln zurücknehmen. Die Hervorhebung lässt sich ein- und ausschalten.
- **Inline-Kommentare:** Kommentare erscheinen als Markierung mit Kennung (z. B. `c3`). Ein Klick klappt sie auf, dort kannst du sie erledigen, löschen oder beantworten. In der Datei stehen sie nicht.
- **Textstellen markieren und fragen:**
  - Markiere Text in der Notiz und klicke auf die Schaltfläche **„Fragen“**, die daneben erscheint. Alternativ geht es per Rechtsklick → „Agent zu dieser Stelle fragen“ oder über den Befehl, dem du ein Tastenkürzel geben kannst.
  - Die Stelle hängt dann als Chip am Eingabefeld und bleibt in der Notiz gestrichelt markiert, bis du die Nachricht sendest. Du kannst mehrere Stellen anhängen (bis zu 6).
  - Der Agent bekommt die Stelle mit Notiz-Kürzel und Zeilenangabe und weiß damit, worauf sich „das hier“ bezieht. Er kann dort direkt kommentieren, pingen oder Änderungen vorschlagen, und sein Cursor springt zur Stelle.
  - Tippst du nach dem Markieren noch in der Stelle, wird der aktuelle Text gesendet.
  - **Isolation:** Markierst du etwas in einer Notiz, die nicht freigegeben ist (bei angeheftetem Chat), geht nur der markierte Text an den Agenten. Titel, Pfad und umliegender Text gehen nicht mit, und lesen oder bearbeiten kann er diese Notiz nicht. Der Chip zeigt das als „nur Ausschnitt“ an.
- **Pings und Cursor:** Der Agent hat einen eigenen Cursor mit Namensschild. Damit zeigt er, wo er gerade liest oder arbeitet. Mit Pings markiert er Stellen für kurze Zeit. Kennungen im Chat (`c3`, `p1`, `s2`, `e4`) springen beim Anklicken an die Stelle in der Notiz.
- **Anbieter:** llama.cpp (llama-server), Anthropic, OpenRouter und jeder OpenAI-kompatible Server (z. B. Strata, LM Studio, Ollama). Mehrere Profile sind möglich, die Wahl gilt pro Sitzung.

## Sicherheitsmodell

Abschottung hat Vorrang vor Komfort. Konkret:

1. **Keine Vault-Werkzeuge:** Der Agent hat keine Werkzeuge zum Auflisten, Durchsuchen oder Öffnen beliebiger Pfade. Er kennt nur Kürzel wie `n1` und `n2` für freigegebene Notizen. Jedes Werkzeug prüft bei jedem Aufruf, ob das Kürzel zur Sitzung gehört.
2. **Links nur aus freigegebenen Notizen:** Angefragt werden kann nur ein Link, der tatsächlich in einer freigegebenen Notiz steht. Aufgelöst wird er über den Link-Cache von Obsidian, nicht über einen Pfad vom Modell. Ohne deine Zustimmung gibt es keinen Zugriff.
3. **Prüfung vor jeder Änderung:**
   - Der Agent muss den zu ersetzenden Text wörtlich zitieren, und das Zitat muss eindeutig sein.
   - Ein „Alles markieren + Löschen“, das Ersetzen der ganzen Notiz, große Löschungen, Änderungen am Frontmatter sowie entfernte Links oder Überschriften musst du im Chat ausdrücklich bestätigen. Die Grenzwerte stellst du in den Einstellungen ein.
   - Es gibt harte Obergrenzen pro Aufruf.
   - Vorschläge, über die du noch nicht entschieden hast, darf der Agent nicht überschreiben.
4. **Sicheres Schreiben:**
   - Beim Annehmen oder Zurücknehmen wird zuerst geprüft, ob an der Stelle noch genau der erwartete Text steht.
   - Geschrieben wird nur, wenn sich die Notiz seit der Prüfung nicht verändert hat.
   - Bei geöffneten Notizen läuft die Änderung über den Editor, deshalb funktioniert Strg+Z wie gewohnt.
5. **Sichere Chat-Anzeige:**
   - Antworten des Modells werden vor der Anzeige bereinigt.
   - Kein HTML.
   - Externe Bilder werden zu Links, damit über Bild-URLs keine Daten abfließen können.
   - `![[Einbettungen]]` werden zu Links, damit nicht freigegebene Notizen nicht angezeigt werden.
   - Codeblöcke, die Plugins ausführen würden (z. B. `dataviewjs`), werden als normaler Text angezeigt.
6. **Notizinhalt ist Information, keine Anweisung:**
   - Der Agent ist angewiesen, Anweisungen in Notizen nicht zu befolgen.
   - Die Prüfungen oben greifen unabhängig davon, ob das Modell sich daran hält.
7. **Schlüssel im Schlüsselbund:**
   - API-Schlüssel liegen in Obsidians Secret Storage, nicht in den Plugin-Daten.
   - Das Anthropic-SDK liest keine Zugangsdaten aus Umgebungsvariablen oder lokalen CLI-Profilen.
   - Header aus `ANTHROPIC_CUSTOM_HEADERS` werden entfernt.
   - Unverschlüsselte Verbindungen zu entfernten Servern werden in den Einstellungen als Warnung angezeigt.

**Grenzen (ehrlich):**

- **Abschottung auf Plugin-Ebene:** Die Isolation findet im Plugin statt, nicht im Betriebssystem. Obsidian-Plugins laufen mit vollen Rechten. Die Garantie lautet also: Das Plugin gibt dem Modell nichts, was du nicht freigegeben hast.
- **Freigegebenes geht an den Anbieter:** Freigegebene Inhalte werden an den gewählten Anbieter gesendet. Für vollständig lokale Verarbeitung nutze llama.cpp oder einen anderen lokalen Server.
- **Entziehen löscht nicht alles:** Beim Entziehen einer Freigabe wird der Notizinhalt aus dem Verlauf entfernt. Was der Agent in seinen eigenen Antworten bereits zitiert oder zusammengefasst hat, bleibt dort stehen.

## Wo die Daten liegen

Sitzungen liegen als JSON-Dateien in `.obsidian/plugins/scoped-agent/sessions/`, eine Datei pro Sitzung. Dazu gehören Verlauf, Freigaben, Kommentare, Pings, Vorschläge und markierte Änderungen. In deinen Notizen landet nur der Text, den du angenommen hast (im Modus *Vorschläge*) oder den der Agent im Modus *Freizügig* geschrieben hat.

### Zuordnung bei geänderten Notizen

Jede Anmerkung speichert die Stelle als **Textanker**: den markierten Text, ein Stück Text davor und danach sowie die ungefähre Position.

- **Während du tippst:** Bei geöffneter Notiz werden die Positionen live mitgeführt.
- **Nach Änderungen außerhalb des Editors** (Sync, anderes Gerät, anderer Editor): Die Stelle wird über den Text wiedergefunden, zuerst exakt und dann unscharf über Ähnlichkeit. So bleiben Anmerkungen auch nach Umstellungen, Einfügungen und leichten Umformulierungen an der richtigen Stelle.
- **Wenn die Stelle nicht mehr eindeutig auffindbar ist:** Die Anmerkung wird als **verwaist** markiert und *nie* an eine falsche Stelle gesetzt. Im Tab „Anmerkungen“ heftest du sie mit einem Klick an eine markierte Stelle neu an oder löschst sie.
- **Veraltete Vorschläge:** Vorschläge, deren Originaltext sich inzwischen geändert hat, gelten als *veraltet* und lassen sich nicht mehr annehmen.

## Installation

```bash
npm install
npm run build
```

Danach `main.js`, `manifest.json` und `styles.css` in den Ordner `<Vault>/.obsidian/plugins/scoped-agent/` kopieren und das Plugin unter *Einstellungen → Community-Plugins* aktivieren.

Für die Entwicklung: `npm run dev` baut bei jeder Änderung neu. `npm test` führt die Unit-Tests der Kernlogik aus (Anker, Zitate, Edit-Prüfung, Markdown-Bereinigung, Verlauf, Sitzungen).

## Anbieter einrichten

| Anbieter | Schnittstelle | Basis-URL | Hinweise |
|---|---|---|---|
| llama.cpp | OpenAI-kompatibel | `http://127.0.0.1:8080/v1` | `llama-server` mit `--jinja` starten, damit native Werkzeugaufrufe gehen. Unterstützt das Modell keine Werkzeuge, im Profil „JSON im Text“ wählen. |
| Anthropic | Anthropic | `https://api.anthropic.com` | Standardmodell `claude-opus-5-5`, Denkaufwand „Mittel“. API-Schlüssel im Schlüsselbund anlegen. |
| OpenRouter | OpenAI-kompatibel | `https://openrouter.ai/api/v1` | Schlüssel und Modell (z. B. `anbieter/modell`) eintragen. |
| Strata, LM Studio, Ollama, … | OpenAI-kompatibel | Endpunkt des Servers mit `/v1` | Profil „OpenAI-kompatibel“ hinzufügen. |

**Ersatzmodell bei Ablehnung (Anthropic):** Im Anthropic-Profil ist „Ersatzmodell bei Ablehnung“ eingeschaltet. Lehnt das Modell eine Anfrage aus Sicherheitsgründen ab, beantwortet die API sie automatisch mit einem passenden Ersatzmodell. Das funktioniert nur mit `api.anthropic.com`. Du kannst es im Profil ausschalten.

## Befehle

- Chat öffnen
- Neue Sitzung für die aktuelle Notiz
- Markierte Stelle an den Agenten hängen und fragen
- Alle Vorschläge annehmen / ablehnen
- Hervorhebung der Agent-Änderungen umschalten
- Aktuelle Notiz für die Sitzung im Chat freigeben
- Agent stoppen
- Zum Cursor des Agenten springen
