# WinDirStat MCP

Der lokale MCP-Server startet WinDirStat im Hintergrund. Eine KI kann damit gezielt Laufwerke oder Ordner untersuchen und mögliche VM-Überbleibsel, KI-Modellgewichte und andere große Dateien zur Prüfung auflisten.

## Einrichtung in Codex

Voraussetzungen sind Windows, Node.js ab 22 und eine WinDirStat-Version ab 2.5 innerhalb der 2.x-Reihe. Der Server verwendet die übliche MSI-Installation. Für ein portables WinDirStat lässt sich die ausführbare Datei über `WINDIRSTAT_EXE` angeben. [Offizielle WinDirStat-Releases](https://github.com/windirstat/windirstat/releases)

Richte den Server in PowerShell ausgehend vom Wurzelordner des geklonten Forks ein.

```powershell
Set-Location tools/windirstat-mcp
npm ci --ignore-scripts
$server = (Resolve-Path .\server.mjs).Path
$node = (Get-Command node.exe).Source
codex mcp add windirstat -- "$node" "$server"
codex mcp get windirstat
```

Starte anschließend eine neue Codex-Sitzung, damit die fünf Werkzeuge zur Verfügung stehen. Für einen anderen MCP-Client verwende den absoluten Node-Pfad als Befehl und den absoluten Pfad zu `server.mjs` als Argument. Der Transport ist `stdio`. Bei einem portablen WinDirStat setze `WINDIRSTAT_EXE` in der Umgebung des Servers auf den absoluten Pfad zur EXE.

## Beispiel

> Scanne `D:\` und `E:\Modelle` im Hintergrund. Liste mögliche VM-Images, Snapshots sowie Ollama- und Hugging-Face-Modelldateien auf. Zeige Pfad, belegten Speicher und den Grund für jeden Treffer.

| Werkzeug | Funktion |
| --- | --- |
| `list_drives` | Zeigt lokale Fest- und Wechsellaufwerke mit freiem Speicher und Status. |
| `start_scan` | Gibt sofort eine Scan-ID zurück und untersucht die ausgewählten Laufwerkswurzeln oder Ordner nacheinander. |
| `scan_status` | Zeigt den Fortschritt des Auftrags. WinDirStat liefert während des Scans keinen Prozentwert. |
| `scan_results` | Liefert pro Kategorie bis zu 200 nach Größe sortierte Treffer in Seiten. |
| `cancel_scan` | Bricht den aktiven Scan ab. |

`scan_results` zeigt logische Dateigröße, belegten Speicher (soweit bekannt) und den Zeitstempel aus dem WinDirStat-Bericht. Ein großes, dünn belegtes VM-Image kann wesentlich weniger Platz auf dem Datenträger belegen, als seine logische Größe vermuten lässt. Hardlinks können denselben Speicher mehrfach in den Ergebnissen ausweisen.

Die Erkennung nutzt Dateinamen und Pfade. Dazu gehören VHD/VHDX, VDI, VMDK, QCOW2, VM-Snapshots, GGUF, Safetensors und typische Modell-Cache-Blobs. WSL, Docker, VM-Software und Modell-Runner können solche Dateien weiterhin benutzen. Prüfe die Zuordnung vor einer Bereinigung in der jeweiligen Anwendung. Der MCP bietet ausschließlich Inventarisierung und Scan-Steuerung.

## Scan-Abdeckung

Der Server verwendet WinDirStats CSV-Export mit einer temporären Kopie der EXE und einem eigenen INI-Profil. Der Scan läuft mit den Rechten des MCP-Clients. WinDirStat kann dadurch geschützte Verzeichnisse auslassen. Verzeichnislinks und eingebundene Volumes werden übersprungen. Der Scan erfasst die sichtbare Datei einer virtuellen Festplatte, ohne ihr Dateisystem zu öffnen. Meldet WinDirStat einen unvollständigen Scan mit verwertbarem Bericht, kennzeichnet der Server die Ergebnisse als `partial`. [WinDirStat-Kommandozeile und Exportformate](https://github.com/windirstat/windirstat/wiki/Command-Line-and-CSV)

Der Export liegt während eines Scans im Windows-Tempverzeichnis. Nach regulärem Abschluss, Fehler oder Abbruch räumt der Server seine temporären Dateien auf. Ein erzwungenes Prozessende kann dort einen Ordner mit dem Präfix `windirstat-mcp-` zurücklassen. Die letzten fünf Scans sind während der MCP-Sitzung abrufbar. Pfade erscheinen in den Antworten des verbundenen MCP-Clients.

## Tests

`npm test` prüft die Dateiklassifizierung und die CSV-Auswertung. Mit `$env:WINDIRSTAT_MCP_E2E = '1'` prüft derselbe Befehl unter Windows zusätzlich die MCP-Verbindung mit WinDirStat und eigens angelegten Testdateien.
