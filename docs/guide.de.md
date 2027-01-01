# Tephra – Anleitung

*Die ausführliche Anleitung auf Deutsch. Die Kurzvorstellung auf Englisch steht in der [README](../README.md).*

Ein KI-Agent in der rechten Seitenleiste von Obsidian, der **nur die Notizen sieht, die du ausdrücklich freigibst**. Er liest, kommentiert, schlägt Änderungen vor oder bearbeitet direkt. Alles, was er tut, wird in der Notiz markiert. Kommentare, Pings, Vorschläge und sein Cursor stehen dabei nie in der Datei selbst.

Die Oberfläche ist auf Deutsch und Englisch verfügbar und folgt der Sprache von Obsidian.

> [!WARNING]
> **Noch in der Erprobung - zuerst ein Backup.** Tephra ist jung und wird noch getestet. Fehler, auch solche, die
> Notizen beschädigen oder löschen, sind nicht ausgeschlossen. Lege vor der Installation eine vollständige Kopie jedes
> Vaults an, in dem du Tephra nutzt, und sichere ihn weiter, solange du das Plugin verwendest. Das Core-Plugin
> *Dateiwiederherstellung* von Obsidian hält Schnappschüsse deiner Notizen und kann helfen, ersetzt aber kein Backup.

> [!NOTE]
> **Vollständig mit KI geschrieben.** Der gesamte Code von Tephra - Plugin und Tests - stammt von einer KI (Claude von
> Anthropic), unter der Anleitung seines Autors. Die Funktionen hat ein Mensch in Obsidian ausprobiert, bisher in einem
> Test-Vault. Die Sicherheit wurde durch ein Audit geprüft, ebenfalls von einer KI und nicht von einem menschlichen
> Sicherheitsexperten.

## Funktionen

- **Sitzung pro Notiz:** Jede Sitzung gehört zu der Notiz, aus der du sie gestartet hast. Der Chat folgt der Notiz, die im Editor offen ist, auch wenn sie sich öffnet, während du im Chat bist. Angeheftet (`/pin`) bleibt er bei einer Notiz. Pro Notiz kann es mehrere Sitzungen geben, zwischen denen du mit `/sessions` wechselst.
  - **Notizen aus dem Chat öffnen:** Öffnest du aus dem Chat heraus eine andere Notiz (über einen Link, eine zitierte Stelle, den Sprung zu einer Änderung oder die Freigabeliste), bleibt der Chat bei seiner Notiz. Unter dem Kopf steht dann „Im Editor ist eine andere Notiz offen“ mit ihrem Namen; der Knopf daneben wechselt zu ihrem Chat. Sobald du im Editor zu einer weiteren Notiz gehst, folgt der Chat wieder.
  - **Neuer Chat:** Ein neuer Chat gehört immer zu der Notiz, die im Editor offen ist, auch wenn der Chat gerade eine andere zeigt. Nur ein angehefteter Chat startet ihn für seine eigene Notiz.
  - **Entwürfe:** Was du ins Eingabefeld tippst und noch nicht sendest, gehört zu diesem einen Chat. Wechselst du den Chat, steht dort dessen eigener Entwurf, und zurück im ersten Chat ist dein Text wieder da, auch nach einem Neustart. Ein neuer Chat, der noch keine Nachricht hat, hat pro Notiz seinen eigenen Entwurf. Zeigen zwei Chat-Fenster denselben Chat, steht in beiden derselbe Text. Entwürfe bleiben auf dem Gerät, auf dem du sie tippst: Sie werden nicht mit dem Vault synchronisiert. Angehängte Textstellen gehören weiterhin zur Notiz und bleiben nur bis zum Neustart.
- **Alle Chats im Überblick:** Der Knopf links oben (oder „Alle Chats …“ im ⋯-Menü) zeigt die Chats aller Notizen, nach Tagen gruppiert und durchsuchbar. Jeder Eintrag zeigt Notiz, erste Frage, Modus, Anzahl der Nachrichten und bisherige Kosten. Ein Klick öffnet den Chat und springt zur Notiz. Ist sie schon in einem Tab offen, wird dieser Tab nach vorn geholt. Rechtsklick bietet „Löschen“.
- **Freigabe beim ersten Senden:** Bevor die erste Nachricht rausgeht, fragt das Plugin, ob der Agent die Notiz sehen darf. Was er damit tun darf, bestimmt allein der Modus.
- **Verlinkte Notizen auf Anfrage:** Der Agent sieht nur die Links in freigegebenen Notizen. Will er eine verlinkte Notiz öffnen, erscheint im Chat eine Anfrage, die du annimmst oder ablehnst. Abgelehnte Notizen fragt er nicht erneut an. Die Anfrage zeigt den vollen Pfad der Notiz. Hat der Agent den Link selbst eingefügt, etwa als Datei-Karte in einer Canvas, steht das auf der Anfrage.
- **Freigaben verwalten:** Im Tab „Freigaben“ fügst du Notizen hinzu oder entziehst den Zugriff. Beim Entziehen wird der Inhalt der Notiz auch aus dem bisherigen Verlauf entfernt.
  - **Ziehen und Ablegen:** Notizen und Ordner ziehst du aus dem Dateiexplorer direkt in den Tab. Die Dateien bleiben dabei, wo sie sind; das Plugin liest nur, welche es sind.
  - **Ordner:** Ein freigegebener Ordner erscheint als eigene Zeile, die du aufklappst, um seine Notizen zu sehen. Freigegeben sind alle Markdown-Notizen darin, auch in Unterordnern und auch solche, die du später hineinlegst. Verschiebst du eine Notiz aus dem Ordner heraus, verliert der Agent den Zugriff darauf (wie beim Entziehen). Den ganzen Vault auf einmal freizugeben geht nicht.
  - Entziehst du eine einzelne Notiz eines freigegebenen Ordners, bleibt sie entzogen, bis du sie wieder hineinziehst oder über „Notiz freigeben“ hinzufügst.
  - Ordner geben nur ihre Markdown-Notizen frei. Canvas- und Base-Dateien gibst du einzeln frei.
- **In jedem Chat freigegeben** (Einstellungen → „In jedem Chat freigegeben“): Notizen, Canvas und Bases in dieser Liste bekommt jeder Chat ohne Nachfrage, neue wie bestehende, etwa eine Base mit deinen offenen Aufgaben. Der Agent hat sie so immer im Blick.
  - Sie stehen wie jede Freigabe im Tab „Freigaben“, mit dem Zusatz „für jeden Chat“. Hat sich eine seit der letzten Nachricht geändert, geht sie mit der nächsten Nachricht mit; bei einer Base zählt auch, welche Notizen sie gerade zeigt.
  - Entziehst du sie in einem Chat, bleibt sie dort entzogen, bis du sie in diesem Chat wieder freigibst. Entfernst du sie aus der Liste, verlieren alle Chats den Zugriff, die sie über die Liste hatten; im Chat steht dann eine Zeile dazu.
  - Bis zu 20 Einträge. Benennst du eine Datei um, zieht der Eintrag mit.
- **Canvas und Bases:** Der Agent kann `.canvas`-Dateien (JSON Canvas) und `.base`-Dateien (YAML) lesen und ändern, als Text, wie sie in der Datei stehen.
  - **Was eine Base zeigt:** Liest der Agent eine Base, wertet Obsidian sie aus, und er bekommt dazu jede Ansicht als Tabelle mit ihren Spalten und bis zu 50 Einträgen (bis zu 5 Ansichten). Wer eine Base freigibt, gibt also auch frei, was sie anzeigt: die Dateinamen und die Werte in ihren Spalten, auch in Formel-Spalten. Eine Formel wie `file("Ordner/Notiz").properties` kann dabei Eigenschaften, Tags und Links von Notizen zeigen, die die Base gar nicht auflistet. Den Text dieser Notizen sieht der Agent nicht; er kann sie einzeln anfragen, wie verlinkte Notizen. Dasselbe gilt für Notizen auf den Karten einer Canvas.
  - **Änderungen prüfen:** Bevor etwas geschrieben wird, prüft das Plugin, ob die Datei danach noch gültig ist: bei einer Canvas etwa, dass jede Verbindung zu einer vorhandenen Karte führt, bei einer Base, dass sie gültiges YAML mit einer Liste von Ansichten bleibt. Eine ungültige Änderung lehnt es ab, und nichts wird geschrieben. Ist die Canvas offen, bleiben deine noch nicht gespeicherten Änderungen erhalten.
  - **Aktive Inhalte:** Webadressen, Bilder, HTML und Plugin-Code sucht das Plugin im entschlüsselten Inhalt, nicht im JSON- oder YAML-Text, in dem Escapes wie `\u0068ttps` sie verstecken könnten: im Markdown jeder Text-Karte einzeln, in Link- und Datei-Karten, in Hintergrundbildern und Farbangaben und in jedem Wert einer Base. Eine neue Link-Karte zählt immer, auch mit bekannter Adresse, denn die Webseite darin sieht die ganze Adresse. Im Modus *Bearbeiten* wartet eine solche Canvas-Änderung auf deine Bestätigung. Bei einem Vorschlag stehen die Warnungen über der Änderung im Chat, bei einer Base auch, wenn sie Filter, Formeln, Spalten, Sortierung oder Grenzen ändert, also das, was der Agent danach sieht.
  - **Im Chat statt im Text:** Weil es in Canvas und Base keinen Text gibt, an dem Karten hängen könnten, zeigt die Aktivitätszeile im Chat die Änderung Zeile für Zeile, mit „Rückgängig“ bzw. „Annehmen“ und „Ablehnen“. Teile einer Änderung gehören zusammen und werden nur gemeinsam übernommen oder zurückgenommen.
  - **Bases nur als Vorschlag:** Änderungen an einer Base sind auch im Modus *Bearbeiten* immer Vorschläge, denn eine Base bestimmt, welche Notizen der Agent zu sehen bekommt.
  - Kommentare, Pings und den Cursor gibt es nur in Markdown-Notizen.
- **Hinweis auf fremden Zugriff:** Darf ein Agent aus dem Chat einer *anderen* Notiz diese Notiz lesen, steht in der Seitenleiste unter dem Kopf eine kompakte Zeile mit dem Namen dieses Chats. Daneben sind Knöpfe zum Öffnen und Entziehen. Arbeitet der Agent gerade, ist die Zeile hervorgehoben. Die Notiz selbst bleibt frei von Hinweisen.
- **Drei Modi** (umschalten über die Pill im Eingabefeld oder `/feedback`, `/suggest`, `/edit`):
  - *Feedback*: Der Agent liest nur, kommentiert, pingt und zeigt. Die Notiz ändert er nie.
  - *Vorschläge*: Änderungen erscheinen als Vorschläge im Text: Nur die Wörter, die sich ändern, sind durchgestrichen, die neuen stehen grün dahinter; was gleich bleibt, bleibt unmarkiert. Neue Zeilen erscheinen als grüner Block zwischen den Zeilen, gerendert wie in der Notiz, auch direkt nach einer Formel, einer Tabelle oder einem Zitat. Ändert ein Vorschlag etwas in dem, was Obsidian selbst zeichnet, also in einer Formel, einer Tabelle, einem Callout oder einer Einbettung, steht die Stelle rot so da, wie sie jetzt ist, und darunter grün so, wie sie mit dem Vorschlag wäre; eine Formel oder Einbettung mitten in einer Zeile steht rot mit der neuen direkt dahinter. Fügt ein Vorschlag nur etwas hinzu, etwa eine Tabellenzeile, bleibt die Stelle unmarkiert stehen, und darunter steht grün die neue Fassung. Mehrere Vorschläge in derselben Tabelle zeigen darunter jeder seine Fassung; bei einer langen Tabelle zeigt jede Fassung nur die Kopfzeile und die Zeilen, die der Vorschlag ändert, ausgelassene Zeilen stehen als „…“. Bilder und eingebettete Inhalte erscheinen in diesen Fassungen als Links. Klickst oder tippst du in eine Formel, ein Callout oder eine Einbettung, zeigt Obsidian ihren Text mit den üblichen Markierungen. In einer Tabelle öffnet Obsidian stattdessen seinen Tabelleneditor, in dem keine Markierungen zu sehen sind; was sich ändert, zeigt dann die Karte. Nur Zeilen, die in ein einfaches Zitat oder einen Codeblock kommen oder sie fortsetzen, stehen grün in der Zeile. Im Quelltextmodus zeichnet Obsidian Formeln, Tabellen und Callouts nicht selbst; Vorschläge darin stehen dort als markierter Text in der Zeile. Jede Karte sagt in wenigen Worten, was genau dieser eine Vorschlag ändert. Auf der Karte des Vorschlags nimmst du ihn mit ✓ an oder lehnst ihn mit ✕ ab, einzeln oder alle auf einmal. Auch direkt in der Aktivitätszeile des Chats kannst du annehmen oder ablehnen. Vorschläge, die Plugin-Code anlegen, ändern oder entfernen, nimmt „alle annehmen“ nicht mit: Sie musst du einzeln annehmen.
    - **Vorschau:** Das Auge auf der Karte zeigt die Notiz so, als wäre der Vorschlag schon übernommen. Ersetzt er ganze Zeilen, siehst du sie gerendert, also etwa Überschriften und Listen. Gerendert werden nur die Zeilen, die sich ändern. Zeilen, die gleich bleiben, und Text, den du inzwischen daneben geschrieben hast, bleiben normaler Text. Nur eine Tabelle, ein Zitat oder ein Codeblock wird immer ganz gezeigt, sobald sich darin etwas ändert. In die Datei wird dabei nichts geschrieben; erst „Annehmen“ ändert die Notiz. Ein zweiter Klick auf das Auge beendet die Vorschau. Bilder und eingebettete Inhalte zeigt die Vorschau nicht.
    - **Formeln:** Formeln im neuen Text (`$…$` und `$$…$$`) erscheinen in der Notiz gerendert, so wie Obsidian sie nach dem Annehmen zeigt. Fügt ein Vorschlag aktive Inhalte ein (siehe unten), bleibt sein Text roh.
    - **Überarbeiten:** Soll der Agent einen Vorschlag ändern, über den du noch nicht entschieden hast, sag es ihm einfach im Chat. Er ersetzt ihn dann durch eine neue Fassung derselben Stelle mit neuer Kennung; der alte Vorschlag verschwindet und steht im Chat als „überarbeitet“. So nimmst du am Ende nur die richtige Fassung an. Genauso kann er den Text seiner offenen Kommentare überarbeiten; die Karte zeigt dann „(überarbeitet)“.
    - **Neuer Text:** Der Pfeil auf der Karte zeigt den neuen Text so, wie er in die Datei käme, als Klartext. Fügt ein Vorschlag Webadressen, Bilder, HTML oder Plugin-Code ein, ist dieser Text von Anfang an aufgeklappt, mit einem Hinweis darüber.
  - *Bearbeiten*: Änderungen werden sofort als rückgängig machbare Editor-Aktion übernommen; die neu geschriebenen Wörter sind farbig markiert, ein roter Strich zeigt, wo Text entfernt wurde; direkt am Rand einer Tabelle, eines Callouts oder einer Formel ist er eine kurze Linie in einer eigenen Zeile. Schreibt eine Änderung in eine Formel, eine Tabelle, ein Callout oder eine Einbettung, ist dieses ganze Stück markiert, der Text drumherum wie sonst. Du kannst sie behalten oder einzeln zurücknehmen.
  - In beiden schreibenden Modi kann der Agent auch eine **leere Notiz füllen** oder neuen Text **ans Ende anhängen**, z. B. die Ergebnisse einer Recherche.
- **Karten neben der Notiz:** Kommentare, Vorschläge und Änderungen erscheinen als Karten in einer Spalte rechts neben dem Text, jede mit ihrer Kennung (z. B. `c3`). Eine dünne Linie verbindet die Karte mit ihrer Textstelle.
  - Zeigst du auf eine Karte oder ihre Stelle, werden beide hervorgehoben. Steht der Cursor in der Stelle, rückt die Karte genau daneben. Ein Klick auf die Karte setzt den Cursor an die Stelle.
  - Auf den Karten erledigst, beantwortest oder löschst du Kommentare. Lange Kommentare zeigen zuerst nur die ersten Zeilen; der Pfeil klappt sie auf.
  - **Markdown und Formeln:** Kommentare und die Begründungen von Vorschlägen und Änderungen erscheinen gerendert wie Antworten im Chat, also mit Fettschrift, Listen und Formeln. Links darin lassen sich auf der Karte nicht anklicken; „Kommentar kopieren“ liefert den Text mit allen Links. Der neue und der vorherige Text bleiben Klartext, damit du siehst, was genau in der Datei steht.
  - **Wenig Platz:** Ist das Fenster zu schmal für die Spalte (etwa mit Dateiexplorer und Chat daneben) oder bist du am Handy, erscheint neben der Zeile nur ein kleines Symbol. Ein Klick darauf öffnet die Karte unter der Zeile, ohne Text zu verdecken.
  - **Kopieren:** Den Text auf den Karten kannst du markieren und mit Strg+C kopieren. Ein Rechtsklick auf eine Karte bietet „Kopieren“ für die Markierung und, je nach Karte, „Kommentar kopieren“, „Neuen Text kopieren“ oder „Vorherigen Text kopieren“ für den ganzen Text. Kopiert wird der Text so, wie er geschrieben ist, Formeln also als LaTeX.
  - In der Datei stehen weder Kommentare noch Karten.
  - **Ansicht eines anderen Plugins:** Zeigt ein Plugin eine Notiz in seiner eigenen Ansicht, etwa Kanban als Board, gibt es dort keine Karten. Der Pfeil „In der Notiz zeigen“ im Tab „Anmerkungen“ öffnet sie dann im Markdown-Editor, mit Karten wie gewohnt, und zwar im Tab, der sie schon zeigt. Liegt die Ansicht des Plugins in einer Seitenleiste, bleibt sie dort, und die Notiz öffnet sich im Hauptbereich. Zurück zur Ansicht des Plugins geht es über dessen Menü. Bei Plugins wie Kanban, die solche Notizen immer in ihrer Ansicht öffnen, bringen auch der Lesemodus und ein Neustart sie zurück.
  - **Aus anderen Chats:** Im Tab „Anmerkungen“ stehen auch offene Vorschläge, Änderungen und Kommentare, die der Chat einer anderen Notiz in dieser Notiz hinterlassen hat, mit denselben Knöpfen und dem Namen dieses Chats.
- **Textstellen markieren und fragen:**
  - In Notizen, die zu einem Chat gehören, erscheint neben markiertem Text die Schaltfläche **„Fragen“**. Alternativ geht es per Rechtsklick oder über den Befehl, dem du ein Tastenkürzel geben kannst.
  - Die Stelle hängt dann als Chip am Eingabefeld und bleibt in der Notiz gestrichelt markiert, bis du die Nachricht sendest. Du kannst bis zu 6 Stellen anhängen.
  - **Isolation:** Markierst du etwas in einer Notiz, die nicht freigegeben ist (bei angeheftetem Chat), geht nur der markierte Text an den Agenten.
- **Webrecherche** (pro Chat mit `/web` oder dem Globus): Der Agent kann im Web suchen und Seiten lesen. Ist sie an, recherchiert er von sich aus, sobald eine Antwort von aktuellen oder genauen Fakten abhängt, statt zu sagen, dass er etwas nicht wissen kann. Unter jeder Antwort steht, welche Suchen er gemacht und welche Seiten er gelesen hat. Suchanbieter: DuckDuckGo (ohne Schlüssel), SearXNG (selbst gehostet), Brave oder Tavily. Anthropic-Profile können stattdessen die serverseitige Websuche von Anthropic nutzen. Seiten abrufen tut aber immer das Plugin selbst, damit für jede Adresse die Herkunftsprüfung gilt (siehe Sicherheitsmodell).
- **Denkaufwand** (pro Chat mit `/effort` oder dem Gehirn-Knopf): Aus, Niedrig, Mittel oder Hoch, bei Anthropic bis Maximal. Gesendet wird er als `reasoning_effort` (llama.cpp, Strata), `reasoning.effort` (OpenRouter) oder `output_config.effort` (Anthropic). Lehnt ein Server die Stufe ab, wiederholt das Plugin die Anfrage einmal mit dem Standard des Servers.
- **Persönliche Anweisungen** (Einstellungen → Chat): Ein Textfeld für alles, was in jedem Chat gelten soll, z. B. wie der Agent dich anspricht, wie ausführlich er antwortet oder was er über dich wissen soll (höchstens 4.000 Zeichen). Sie stehen am Ende des Systemprompts. Ton, Sprache und Länge richten sich nach ihnen. Was der Agent lesen und ändern darf, können sie nicht erweitern. Verlangt deine aktuelle Nachricht etwas anderes, gilt die Nachricht.
- **Streaming, Formeln, Statistik:**
  - Antworten erscheinen, während sie entstehen.
  - Formeln werden mit MathJax gerendert.
  - Unter jeder Antwort stehen die Ausgabegeschwindigkeit (tok/s), die Prefill-Zeit und der Anteil der Cache-Treffer. Aufgeklappt zeigt eine Tabelle die Werte für jeden einzelnen Modellaufruf.
  - **Anbieter und Kosten:** Unter jeder Antwort steht außerdem, über welchen Anbieter das Modell lief (bei OpenRouter z. B. „über Google“) und was die Antwort gekostet hat. Auch bei ausgeschalteter Statistik bleibt diese Zeile sichtbar. Die Kosten des ganzen Chats stehen im Eingabefeld neben dem Kontextring.
    - Bei OpenRouter kommen Preis und Anbieter direkt vom Server. Das Plugin fragt kurz nach der Antwort zusätzlich `/generation` ab und übernimmt den endgültigen Preis.
    - Bei anderen Anbietern schätzt das Plugin den Preis aus den Listenpreisen der Modellliste des Endpunkts bzw. von models.dev. Geschätzte Preise erkennst du an einer Tilde (`~0,012 $`). Lokale Server bekommen keinen Preis.
- **Kontextanzeige:** Ein Ring im Eingabefeld zeigt, wie voll das Kontextfenster ist. Die Größe des Fensters fragt das Plugin beim Server ab (llama.cpp und Strata über `/props`, OpenRouter und Anthropic über ihre Modelllisten). Meldet der Server nichts (z. B. OpenAI, Mistral, Groq), schlägt das Plugin bei [models.dev](https://models.dev) nach. Du kannst die Größe auch im Profil eintragen.
  - Für models.dev lädt das Plugin die ganze öffentliche Liste (etwa 7 MB, wöchentlich neu) und sucht lokal darin. Welches Modell du nutzt, erfährt models.dev also nicht.
  - Lokale Server werden nie nachgeschlagen, denn ihr Fenster ist das, womit sie gestartet wurden.
  - Abschaltbar in den Einstellungen.
- **Lange Notizen abschnittsweise:** Ist eine Notiz länger als die Schwelle in den Einstellungen (Standard 16.000 Zeichen) und hat sie mindestens zwei Überschriften, bekommt der Agent zuerst nur ihre Gliederung: nummerierte Überschriften mit Größe.
  - Er liest dann gezielt die Abschnitte, die er braucht. Reicht einer, liest er nicht weiter. Sagst du „Konzentrier dich auf X“, liest er nur X.
  - Im Kontext sieht er, wie viel er von jeder Notiz kennt und welche gelesenen Abschnitte du seitdem geändert hast. So liest er nur diese neu.
  - Hat er eine lange Notiz nur zum Teil gelesen, steht unter der Antwort, welche Abschnitte und wie viel Prozent. Außerdem soll er es in der Antwort selbst sagen.
- **Suche in Notizen (wie Strg+F):** Sucht der Agent etwas Bestimmtes, etwa einen Begriff, einen Namen oder eine Zahl, durchsucht er die freigegebene Notiz, statt sie zu lesen. Er bekommt jede Fundstelle (bis zu 25) als kurzen Auszug mit der Nummer des Abschnitts und liest danach nur die Abschnitte mit Treffern.
  - Groß- und Kleinschreibung und Zeilenumbrüche zwischen Wörtern spielen keine Rolle. Mehrere Varianten trennt er mit `|`, z. B. `Lernrate|learning rate`.
  - Gesucht wird nur in freigegebenen Notizen, nie im ganzen Vault. Die Auszüge zählen zu dem, was er von der Notiz gelesen hat, und werden beim Entziehen der Freigabe aus dem Verlauf entfernt.
- **Taschenrechner:** Für jede Zahl, die der Agent ausrechnet, prüft oder in eine Notiz schreibt (Summen, Prozente, Mehrwertsteuer, Durchschnitte, Rechnungsbeträge), nutzt er einen eingebauten Rechner, statt im Kopf zu rechnen.
  - Dezimalzahlen rechnet er exakt (0,1 + 0,2 = 0,3), gerundet wird kaufmännisch. Zwischenergebnisse kann er benennen (`netto = 120 + 80.5`) und in den nächsten Zeilen weiterverwenden.
  - Im Chat steht jede Rechnung mit ihrem Ergebnis. Ein ≈ heißt gerundet, etwa bei 10 / 3 oder Wurzeln. Bei gerundeten Werten führt der Rechner mit, wie groß der Fehler höchstens ist, und zeigt nur die Ziffern, die sicher stimmen (höchstens 12). Ist nicht einmal die erste sicher, steht die Fehlergrenze dabei, etwa „≈ 0 (±2.4e-16)“ für sin(pi).
  - Der Rechner ist Teil des Plugins. Er wertet nur Rechenausdrücke aus, führt keinen Code aus und sieht keine Notizen.
- **Automatisches Zusammenfassen:** Füllt sich das Kontextfenster (Standard 80 %), fasst das Modell die bisherige Unterhaltung zusammen und arbeitet mit der Zusammenfassung weiter. Das geht auch mitten in einer Aufgabe.
  - Läuft eine Anfrage trotzdem über, fasst das Plugin ohne die Notizinhalte zusammen und versucht es einmal neu.
  - Im Chat bleibt alles sichtbar, eine Trennlinie zeigt die Stelle. Dort kannst du die Zusammenfassung aufklappen.
  - Von Hand geht es mit `/compact`.
- **Lernkarten in Lernsets** (Tab „Lernkarten“ oder `/cards`): Bitte den Agenten, aus der Notiz Lernkarten zu machen. Er legt sie mit einem eigenen Werkzeug an, in jedem Modus, denn die Notiz bleibt unverändert.
  - **Lernsets:** Der Agent fasst Karten zu einem Thema in einem Set zusammen. Für ein anderes Thema legt er ein neues Set an, sonst erweitert er ein bestehendes. Doppelte Fragen innerhalb eines Sets legt er nicht an.
  - **Übersicht:** Der Tab zeigt die Sets einer Notiz mit Kartenzahl und dem Datum der letzten Runde. Über das Menü eines Sets lässt du es vom Agenten erweitern, benennst es um oder löschst es. Die Karten eines Sets kannst du dort aufklappen und einzeln ansehen oder löschen.
  - **Lernrunde:** Ein Klick auf ein Set startet eine Runde. Ein Klick oder Tipp dreht die Karte animiert um.
    - Dann wischst du sie mit Maus, Finger oder Stift nach rechts, wenn du es wusstest, oder nach links, wenn nicht.
    - Dasselbe geht mit den Knöpfen unter der Karte oder mit der Tastatur: Leertaste dreht um, ← und → bewerten, Esc führt zurück zur Übersicht.
    - „Gewusst“ hakt die Karte für diese Runde ab. „Nicht gewusst“ legt sie ans Ende der Reihe, bis du jede Karte gewusst hast.
    - Danach kannst du die Runde wiederholen oder zur Übersicht zurückgehen.
  - **Favoriten:** Mit dem Stern auf der Karte oder in der Kartenliste markierst du Karten. Lernen kannst du dann nur die Favoriten eines Sets oder alle Favoriten der Notiz.
  - **Abfragekarten** für Fakten und Begriffe: Frage lesen, umdrehen, wischen.
  - **Erklärkarten** für Konzepte und Zusammenhänge: Du erklärst den Sachverhalt unter der Karte in eigenen Worten.
    - Das Modell des Chats prüft die Erklärung gegen Musterlösung und Kernpunkte. Es sagt, was stimmt, was fehlt, was nicht stimmt, und gibt einen Tipp.
    - Danach dreht sich die Karte zur Musterlösung um, und der Knopf, der zur Prüfung passt, ist markiert.
    - Gesendet werden nur die Karte und deine Erklärung, nicht die Notiz.
  - **Gespeichert zur Notiz:** Die Sets einer Notiz liegen im Plugin-Ordner, nicht in der Datei, ziehen beim Umbenennen mit und bleiben auch ohne Chat erhalten. Karten aus früheren Versionen landen in einem Set mit dem Namen der Notiz.
- **Pings und Cursor:** Der Agent hat einen eigenen Cursor mit Namensschild. Damit zeigt er, wo er gerade liest oder arbeitet. Mit Pings markiert er Stellen für kurze Zeit.
- **Anbieter:** Strata, llama.cpp (llama-server), Anthropic, OpenRouter und jeder OpenAI-kompatible Server (z. B. LM Studio, Ollama). Mehrere Profile (Endpunkte) sind möglich.
- **Modellauswahl im Chat:** Die Modell-Pill im Eingabefeld (oder `/model`) öffnet eine Suche über alle Modelle des Endpunkts. Bei OpenRouter sind das mehrere Hundert, jeweils mit Kontextgröße und Preis pro 1 Mio. Tokens.
  - Oben stehen die **zuletzt genutzten Modelle** aller Endpunkte. Das Plugin merkt sich die letzten acht.
  - Über die Chips oben wechselst du den Endpunkt. Eine nicht gelistete Modell-ID kannst du direkt eintippen und verwenden.
  - Modelle ohne Werkzeugunterstützung blendet die Suche aus, außer das Profil nutzt „JSON im Text“.
  - Die Wahl gilt pro Chat. Das Modell im Profil bleibt der Standard für neue Chats.
  - Die Liste wird beim Öffnen geladen und 30 Minuten zwischengespeichert. Gesendet wird dabei nur dein API-Schlüssel an den gewählten Endpunkt.

## Slash-Befehle

Tippe `/` im Eingabefeld. Mit `//` am Anfang sendest du einen normalen Text, der mit einem Schrägstrich beginnt.

| Befehl | Wirkung |
|---|---|
| `/feedback`, `/suggest`, `/edit` | Modus wechseln |
| `/web [on\|off]` | Webrecherche umschalten |
| `/effort [off\|low\|medium\|high\|default]` | Denkaufwand für diesen Chat |
| `/model [Name]` | Modell wählen (ohne Namen öffnet sich die Suche) |
| `/compact` | Unterhaltung zusammenfassen, um Kontext freizumachen |
| `/cards` | Lernkarten dieser Notiz öffnen |
| `/new`, `/sessions` | Neuer Chat bzw. anderer Chat dieser Notiz |
| `/share` | Weitere Notiz freigeben |
| `/pin` | Chat anheften oder lösen |
| `/accept`, `/reject` | Alle offenen Vorschläge annehmen oder ablehnen |
| `/stop` | Agent stoppen |
| `/settings`, `/delete`, `/help` | Einstellungen, Chat löschen, alle Befehle |

Die Befehle heißen in jeder Sprache der Oberfläche gleich (englisch); nur ihre Beschreibungen sind übersetzt.

## Prompt-Cache

Lokale Server und Anthropic verarbeiten einen unveränderten Anfang des Prompts nicht neu. Das Plugin hält diesen Anfang deshalb stabil:

- Werkzeugliste und Systemprompt sind in jedem Modus gleich. Was der Modus erlaubt, prüft das Plugin beim Ausführen.
- Ein Moduswechsel wird dem Agenten als Zeile in der nächsten Nachricht mitgeteilt, frühere Nachrichten bleiben unverändert.
- Genauso erfährt der Agent **Datum, Wochentag, Uhrzeit und Zeitzone** mit jeder Nachricht, nicht über den Systemprompt. So kennt er immer das aktuelle Datum und sieht, wie viel Zeit zwischen zwei Nachrichten lag, ohne dass der Cache verloren geht. Ebenso erfährt er die Sprache der Oberfläche und, zu Beginn und nach einem Wechsel, welches Modell gerade antwortet.
- Die persönlichen Anweisungen hängen am Ende des Systemprompts. Ändern sich die Anweisungen, verarbeitet der Anbieter den Anfang der nächsten Anfrage einmal neu, danach greift der Cache wieder.
- „Alte Notizkopien kürzen“ ist standardmäßig aus, weil es frühere Nachrichten ändern würde.
- Ein Wechsel des Denkaufwands *mitten im Chat* kostet bei Anthropic den Cache der bisherigen Nachrichten. Bei lokalen Modellen hängt es vom Chat-Template ab.
- Für die Zusammenfassung hängt das Plugin nur eine Bitte an die bisherige Anfrage an, der Verlauf kommt also aus dem Cache. Danach beginnt der Cache mit der Zusammenfassung neu.
- Fester Anfang jeder Anfrage: Systemprompt (etwa 10.000 Zeichen, rund 2.500 Tokens, plus deine persönlichen Anweisungen) und Werkzeugbeschreibungen (etwa 9.300 Zeichen, rund 2.500 Tokens). Die genaue Zahl hängt vom Tokenizer des Modells ab.

## Sicherheitsmodell

Abschottung hat Vorrang vor Komfort. Konkret:

1. **Keine Vault-Werkzeuge:** Der Agent hat keine Werkzeuge zum Auflisten, Durchsuchen oder Öffnen beliebiger Pfade. Er kennt nur Kürzel wie `n1` und `n2` für freigegebene Notizen. Jedes Werkzeug prüft bei jedem Aufruf, ob das Kürzel zur Sitzung gehört.
2. **Links nur aus freigegebenen Notizen:** Angefragt werden kann nur ein Link, der tatsächlich in einer freigegebenen Notiz steht. Aufgelöst wird er über den Link-Cache von Obsidian, nicht über einen Pfad vom Modell. Ohne deine Zustimmung gibt es keinen Zugriff.
3. **Prüfung vor jeder Änderung:**
   - Der Agent muss den zu ersetzenden Text wörtlich zitieren, und das Zitat muss eindeutig sein.
   - Ein „Alles markieren + Löschen“, das Ersetzen der ganzen Notiz, große Löschungen, Änderungen am Frontmatter sowie entfernte Links oder Überschriften musst du im Chat ausdrücklich bestätigen. Die Grenzwerte stellst du in den Einstellungen ein.
   - Im Modus *Bearbeiten* gilt das auch für neue Webadressen, Bilder und Einbettungen, HTML sowie Adressen in Stilen (`url(…)`, etwa in einer Formel mit `\style`), denn Obsidian würde sie beim Anzeigen laden. Die Bestätigung zeigt den vollständigen neuen Text. Im Modus *Vorschläge* zeigt die Karte eines solchen Vorschlags den neuen Text von Anfang an als Klartext, bevor du annimmst.
   - **Plugin-Code** fragt jedes Mal nach: Legt der Agent einen Codeblock an, den ein Plugin ausführt oder auswertet (z. B. `dataview`, `dataviewjs`, `tasks`, `button`), ändert er so einen Block oder entfernt er ihn, musst du das im Modus *Bearbeiten* bestätigen. Dasselbe gilt für Inline-Abfragen wie `` `= this.file.name` `` oder `` `$= …` ``. Gewöhnliche Codeblöcke (z. B. `python`, `js`, `json`, `mermaid`) und Codeblöcke ohne Sprache gelten nicht als Plugin-Code. Unbekannte Sprachen behandelt das Plugin vorsichtshalber als Plugin-Code.
   - Die Grenzen gelten auch für viele kleine Änderungen hintereinander: Verglichen wird zusätzlich mit dem Stand vor der Aufgabe, damit niemand eine große Löschung in kleine Schritte zerlegen kann.
   - Es gibt harte Obergrenzen pro Aufruf.
   - Vorschläge, über die du noch nicht entschieden hast, darf der Agent nicht überschreiben. Überarbeiten darf er nur seine eigenen offenen Vorschläge in derselben Notiz, und nur mit einer Änderung an derselben Stelle, die sie ausdrücklich ersetzt. Im Modus *Vorschläge* entscheidest du über die neue Fassung wieder. Im Modus *Bearbeiten* steht sie gleich in der Notiz. Nimmst du alle Änderungen dieser Überarbeitung mit „Zurücknehmen“ zurück, ist der alte Vorschlag wieder offen. Hast du einen Vorschlag inzwischen angenommen oder abgelehnt, zieht der Agent ihn nicht zurück.
4. **Sicheres Schreiben ohne Sperre:**
   - Geschrieben wird nur, wenn an der Stelle noch genau der Text steht, den der Agent gelesen hat. Hast du inzwischen etwas geändert, wird die Änderung abgewiesen und der Agent liest neu. Die Notiz muss deshalb nicht gesperrt werden.
   - Bei geöffneten Notizen läuft die Änderung über den Editor, deshalb funktioniert Strg+Z wie gewohnt.
5. **Webrecherche mit Herkunftsprüfung:**
   - Adressen aus einer Suche, aus deinen Nachrichten oder aus einer freigegebenen Notiz ruft der Agent direkt auf. Jede andere Adresse, etwa eine selbst zusammengesetzte, zeigt dir das Plugin vorher vollständig an, den Server fett hervorgehoben, und ruft sie nur auf, wenn du zustimmst. Aufgerufen wird genau die angezeigte Adresse. So kann eine eingeschleuste Anweisung keine Notizinhalte unbemerkt in einer Adresse nach außen schicken.
   - Lehnst du eine Adresse ab, fragt der Agent im selben Chat nicht noch einmal danach.
   - Adressen, die der Agent selbst in eine Notiz geschrieben hat (auch über angenommene Vorschläge), zählen nicht als „aus der Notiz“ und brauchen deshalb ebenfalls deine Zustimmung. Das Plugin merkt sie sich in `agent-urls.json`, auch über einen Neustart hinweg.
   - Adressen im lokalen Netz und auf diesem Rechner sind gesperrt. Am Desktop prüft das Plugin dabei auch, wohin ein Name tatsächlich aufgelöst wird, und jede Weiterleitung einzeln. Auf Mobilgeräten wird nur die Adresse selbst geprüft.
   - Webrecherche ist pro Chat ausgeschaltet, bis du sie einschaltest.
6. **Sichere Chat-Anzeige:**
   - Antworten des Modells werden vor der Anzeige bereinigt: Zeichen, mit denen HTML oder ein Bild beginnen würde, werden mit einem unsichtbaren Trennzeichen entschärft, unabhängig davon, wie der Markdown-Parser den Text liest. Nach dem Rendern entfernt das Plugin außerdem alle Bilder, eingebetteten Inhalte, Skripte und Ereignis-Attribute.
   - Kein HTML.
   - Externe Bilder werden zu Links. Beim Anzeigen eines Bildes würde Obsidian es vom fremden Server herunterladen; in der Bildadresse könnten Notizinhalte stecken, und der Server sähe außerdem deine IP-Adresse und den Zeitpunkt.
   - Links zeigen nur auf `http`, `https`, `mailto` oder interne Notizen. Interne Links öffnen nur bestehende Notizen und legen keine neuen an.
   - `![[Einbettungen]]` werden zu Links, damit nicht freigegebene Notizen nicht angezeigt werden.
   - Codeblöcke, die Plugins ausführen würden (z. B. `dataviewjs`), werden als normaler Text angezeigt.
   - Formeln in Vorschlägen werden genauso bereinigt, bevor sie erscheinen, und lassen sich nicht anklicken.
   - Kommentare und Begründungen auf den Karten werden wie Antworten im Chat bereinigt. Links darin lassen sich auf der Karte nicht anklicken.
   - In Formeln werden `<` und `>` zu `\lt` und `\gt`.
7. **Notizinhalt ist Information, keine Anweisung:**
   - Der Agent ist angewiesen, Anweisungen in Notizen und Webseiten nicht zu befolgen.
   - Die Prüfungen oben greifen unabhängig davon, ob das Modell sich daran hält.
8. **Schlüssel im Schlüsselbund:**
   - API-Schlüssel liegen in Obsidians Schlüsselbund (Secret Storage), nicht in den Plugin-Daten. In den Einstellungen steht nur der Name des Eintrags.
   - Seit Obsidian 1.11.5 ist der Schlüsselbund auf der Platte mit der Verschlüsselung des Betriebssystems gesichert. Unter Linux braucht das kwallet oder gnome-libsecret.
   - Das Anthropic-SDK liest keine Zugangsdaten aus Umgebungsvariablen oder lokalen CLI-Profilen.
   - Header aus `ANTHROPIC_CUSTOM_HEADERS` werden entfernt.
   - Unverschlüsselte Verbindungen zu entfernten Servern werden in den Einstellungen als Warnung angezeigt.
9. **Endpunkte pro Gerät bestätigt:** Ändert sich die Adresse, der Typ oder der Schlüsseleintrag eines Profils außerhalb der Einstellungen dieses Geräts (z. B. durch Sync der Plugin-Daten), sendet das Plugin nichts dorthin, bis du die neue Adresse in den Einstellungen bestätigst. Beim ersten Start mit dieser Prüfung gelten die vorhandenen Profile als bestätigt. Die Bestätigungen liegen im lokalen Speicher von Obsidian auf diesem Gerät, nicht im Vault.
10. **Gespeicherte Sitzungen werden geprüft:** Sitzungsdateien liegen im Vault. Freigaben darin, die nicht die erwartete Form haben, werden beim Laden verworfen.
11. **Ein Wächter für alle Dateizugriffe:**
    - Jeder Lese- und Schreibzugriff des Plugins läuft über ein einziges Modul (`src/security/FileGuard.ts`). Es erreicht nur die Notizen, die im jeweiligen Chat freigegeben sind, und den eigenen Plugin-Ordner `.obsidian/plugins/tephra`. Als Notizen gelten Markdown-Dateien, Canvas (`.canvas`) und Bases (`.base`); andere Dateien wie Bilder oder PDFs erreicht es nie.
    - Eine Base wertet Obsidian selbst aus: Das Plugin lässt sie unsichtbar rendern und übernimmt nur die Zeilen und Spalten, die sie anzeigt.
    - Pfade mit `..`, absolute Pfade, Laufwerksbuchstaben und andere Ordner unter `.obsidian` weist es ab, bevor Obsidian sie überhaupt sieht. Auch bei einem Fehler im Plugin oder einem per Prompt-Injection gekaperten Agenten bleiben nicht freigegebene Notizen und die Dateien auf deinem Rechner außer Reichweite.
    - Deine eigenen Aktionen, etwa das Annehmen eines Vorschlags oder das Zurücknehmen einer Änderung, dürfen zusätzlich Notizen erreichen, in denen der Chat noch Markierungen hat, auch nachdem du die Freigabe entzogen hast. Der Agent darf das nicht.
    - Ein Architekturtest schlägt fehl, sobald anderer Code den Vault, das Dateisystem oder Node-Module direkt anspricht.

**Grenzen (ehrlich):**

- **Abschottung auf Plugin-Ebene:** Die Isolation findet im Plugin statt, nicht im Betriebssystem. Obsidian-Plugins laufen mit vollen Rechten. Die Garantie lautet also: Das Plugin gibt dem Modell nichts, was du nicht freigegeben hast.
- **Auch der Wächter ist Teil des Plugins:** Er schützt vor Fehlern im Plugin-Code und vor dem Agenten, nicht vor anderen Plugins oder vor Schadcode, der das Plugin selbst verändert. Dateinamen sieht das Plugin weiterhin, etwa für die Auswahl beim Freigeben und zum Auflösen von Links. Um Markierungen zu zeichnen, liest es außerdem den Text geöffneter Editoren mit; an den Agenten geht davon nur Freigegebenes.
- **Freigegebenes geht an den Anbieter:** Freigegebene Inhalte und deine persönlichen Anweisungen werden an den gewählten Anbieter gesendet, Suchanfragen an den gewählten Suchanbieter. Für vollständig lokale Verarbeitung nutze einen lokalen Server und SearXNG oder lass die Webrecherche aus.
- **Entziehen löscht nicht alles:** Beim Entziehen einer Freigabe wird der Notizinhalt aus dem Verlauf entfernt, auch aus den Werkzeugaufrufen des Agenten. Was der Agent in seinen eigenen Antworten oder in einer Zusammenfassung des Chats bereits zitiert oder zusammengefasst hat, bleibt dort stehen.
- **Schlüsselbund:** Andere Obsidian-Plugins können den Schlüsselbund ebenfalls lesen. Die Verschlüsselung des Betriebssystems schützt die Datei auf der Platte, nicht vor Programmen, die unter deinem Benutzerkonto laufen.
- **Eingebettete Inhalte in Notizen:** Bilder, Einbettungen und Code, die bereits in deinen Notizen stehen, rendert Obsidian wie gewohnt. Die Prüfung oben gilt für das, was der Agent neu hineinschreibt.

## Netzwerkzugriffe

Tephra verbindet sich nur mit dem, was du einrichtest oder einschaltest. Es gibt keine Telemetrie, keine Statistik und kein eigenes Konto.

- **Dein Modellanbieter:** Jede Nachricht geht an den Endpunkt des gewählten Profils, zusammen mit dem Verlauf, deinen persönlichen Anweisungen und den Teilen freigegebener Notizen, die der Agent liest. Außerdem fragt das Plugin dort die Liste der Modelle ab. Mit einem lokalen Server (llama.cpp, LM Studio, Ollama, …) verlässt nichts deinen Rechner.
- **Webrecherche, nur in Chats, in denen du sie einschaltest:** In jedem neuen Chat ist sie aus. Suchanfragen gehen an den gewählten Suchanbieter (DuckDuckGo, deine SearXNG-Instanz, Brave, Tavily oder die serverseitige Suche von Anthropic), und der Agent ruft Seiten aus den Ergebnissen, deinen Nachrichten oder freigegebenen Notizen auf, jede andere Adresse nur nach deiner Zustimmung. Adressen im lokalen Netz sind gesperrt.
- **models.dev:** für gehostete Modelle, deren Server Kontextgröße oder Preise nicht meldet. Das Plugin lädt die öffentliche Modellliste herunter (etwa 7 MB, höchstens einmal pro Woche) und durchsucht sie auf deinem Gerät: Es wird kein Modellname, Chat oder Notizinhalt gesendet. Lokale Server werden nie nachgeschlagen. In den Einstellungen kannst du das ausschalten.

## Wo die Daten liegen

Sitzungen liegen als JSON-Dateien in `.obsidian/plugins/tephra/sessions/`, eine Datei pro Sitzung. Dazu gehören Verlauf, Freigaben, Kommentare, Pings, Vorschläge und markierte Änderungen. In deinen Notizen landet nur der Text, den du angenommen hast (Modus *Vorschläge*) oder den der Agent im Modus *Bearbeiten* geschrieben hat.

Entwürfe aus dem Eingabefeld, die du noch nicht gesendet hast, liegen im lokalen Speicher von Obsidian auf diesem Gerät, nicht im Vault und nicht in einer synchronisierten Datei. Das Plugin behält die 200 zuletzt geänderten, zusammen höchstens 500.000 Zeichen; darüber fallen die ältesten weg. Ein Entwurf über 100.000 Zeichen wird nicht gespeichert: Er bleibt nur, bis Obsidian geschlossen oder das Plugin neu geladen wird, und das Plugin sagt dir dann Bescheid. Ist der lokale Speicher voll, behält das Plugin die gespeicherten Entwürfe, die du seit dem letzten Speichern nicht geändert hast; geänderte bleiben nur bis zum Neustart, und auch das sagt dir das Plugin einmal. Ein Entwurf verschwindet, sobald du ihn sendest oder das Feld leerst. Er wird auch gelöscht, wenn du seinen Chat löschst oder die Notiz eines neuen Chats, und mit *Einstellungen → Daten → Alle Chats löschen*.

Lernkarten liegen in `.obsidian/plugins/tephra/flashcards/`, eine Datei pro Notiz mit ihren Lernsets, Favoriten und der letzten Prüfung von Erklärungen. Wird die Notiz gelöscht, legt das Plugin die Datei 30 Tage beiseite: Stellst du die Notiz wieder her (Papierkorb, Sync), sind die Sets wieder da. Danach wird die Datei gelöscht.

Welche Notizen mit dem Agenten verbunden sind, zeigt *Einstellungen → Daten → Verbundene Notizen*: jede Notiz mit eigenem Chat oder mit einer Freigabe in einem Chat, dazu die Zahl der Chats und Lernsets. Ein Klick öffnet die Notiz.

Adressen, die der Agent in Notizen geschrieben hat, liegen in `.obsidian/plugins/tephra/agent-urls.json` (höchstens 5.000).

Die zwischengespeicherte Modellliste von models.dev liegt in `.obsidian/plugins/tephra/models-dev.json`.

### Zuordnung bei geänderten Notizen

Jede Anmerkung speichert die Stelle als **Textanker**: den markierten Text, ein Stück Text davor und danach sowie die ungefähre Position.

- **Während du tippst:** Bei geöffneter Notiz werden die Positionen live mitgeführt.
- **Nach Änderungen außerhalb des Editors** (Sync, anderes Gerät, anderer Editor): Die Stelle wird über den Text wiedergefunden, zuerst exakt und dann unscharf über Ähnlichkeit.
- **Wenn die Stelle nicht mehr eindeutig auffindbar ist:** Die Anmerkung wird als **verwaist** markiert und *nie* an eine falsche Stelle gesetzt. Im Tab „Anmerkungen“ heftest du sie mit einem Klick an eine markierte Stelle neu an oder löschst sie.
- **Veraltete Vorschläge:** Vorschläge, deren Originaltext sich inzwischen geändert hat, gelten als *veraltet* und lassen sich nicht mehr annehmen.

## Installation

In Obsidian *Einstellungen → Community-Plugins* öffnen und Community-Plugins einschalten, falls sie noch aus sind. Dann **Durchsuchen** wählen, nach **Tephra** suchen, **Installieren** und anschließend **Aktivieren**. Der Chat liegt danach als Tab in der rechten Seitenleiste, auch am Handy, wo es kein Menüband am Rand gibt. Das passiert einmal pro Gerät: Schließt du den Tab, bleibt er zu, und du öffnest den Chat wieder über das Roboter-Symbol im Menüband oder den Befehl „Chat öffnen“. Neue Versionen bietet Obsidian danach unter *Einstellungen → Community-Plugins → Nach Updates suchen* an.

Von Hand: Die ZIP-Datei des [neuesten Releases](https://github.com/johnnyjack123/obsidian-tephra/releases/latest) in `<Vault>/.obsidian/plugins/` entpacken (es entsteht der Ordner `tephra`) und das Plugin unter *Einstellungen → Community-Plugins* aktivieren.

Aus dem Quellcode:

```bash
npm install
npm run build
```

Danach `main.js`, `manifest.json` und `styles.css` in den Ordner `<Vault>/.obsidian/plugins/tephra/` kopieren und das Plugin aktivieren.

Für die Entwicklung: `npm run dev` baut bei jeder Änderung neu. `npm test` führt die Unit-Tests der Kernlogik aus. Abgedeckt sind Anker, Zitate, Edit-Prüfung, Markdown- und Formelbereinigung, Verlauf, Sitzungen, Entwürfe, Stream-Parser, Statistik, Webadressen, Slash-Befehle und Übersetzungen.

## Anbieter einrichten

Ein Profil legst du in *Einstellungen → Tephra* über das **+** neben *Modelle* an und wählst dabei eine Vorlage. Ein Klick auf das Profil öffnet seine Einstellungen; dort machst du es auch zum Standard oder löschst es.

| Anbieter | Schnittstelle | Basis-URL | Hinweise |
|---|---|---|---|
| Strata | OpenAI-kompatibel | `http://127.0.0.1:8080/v1` | Kontextgröße, Token-Zahlen und Zeiten meldet Strata selbst. Eine Websuche bietet die Strata-API nicht; die Recherche übernimmt das Plugin. |
| llama.cpp | OpenAI-kompatibel | `http://127.0.0.1:8080/v1` | `llama-server` mit `--jinja` starten, damit native Werkzeugaufrufe gehen. Unterstützt das Modell keine Werkzeuge, im Profil „JSON im Text“ wählen. |
| Anthropic | Anthropic | `https://api.anthropic.com` | Standardmodell `claude-opus-5-5`, Denkaufwand „Mittel“. API-Schlüssel im Schlüsselbund anlegen. |
| OpenRouter | OpenAI-kompatibel | `https://openrouter.ai/api/v1` | Schlüssel und Standardmodell (z. B. `anbieter/modell`) eintragen. Weitere Modelle wählst du im Chat über die Modell-Pill. |
| LM Studio, Ollama, … | OpenAI-kompatibel | Endpunkt des Servers mit `/v1` | Profil „OpenAI-kompatibel“ hinzufügen. |

**Ersatzmodell bei Ablehnung (Anthropic):** Im Anthropic-Profil ist „Ersatzmodell bei Ablehnung“ eingeschaltet. Lehnt das Modell eine Anfrage aus Sicherheitsgründen ab, beantwortet die API sie automatisch mit einem passenden Ersatzmodell. Das funktioniert nur mit `api.anthropic.com`. Du kannst es im Profil ausschalten.

## Befehle (Befehlspalette)

- Chat öffnen
- Neuer Chat für die aktuelle Notiz
- Agent zur markierten Stelle fragen
- Alle Vorschläge in dieser Notiz annehmen / ablehnen
- Hervorhebung der Agent-Änderungen umschalten
- Aktuelle Notiz für den Chat freigeben
- Agent stoppen
- Zum Cursor des Agenten springen
