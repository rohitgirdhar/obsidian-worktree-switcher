# Changelog

## 0.0.13, 2026-12-31

Each worktree in the panel has a copy icon. Click it to copy the worktree's
path, folder name, branch name, full or short commit hash, or last commit
message. If either label shows the most-changed file, the menu offers that
file's path too. Details a worktree lacks, such as the branch of a detached
HEAD, are left out.

## 0.0.12, 2026-12-23

Reading view no longer tints new and edited text, so notes are easier to read.
It keeps the green and blue bars and red notches in the margin. Hover a blue bar
or red notch to see main's text. The editor still has its text highlights.

## 0.0.11, 2026-12-22

Reading view now shows the change marks that Live Preview and Source mode
have. Bars and tints mark new and edited paragraphs, headings, list items,
table rows, callouts and code blocks, and red notches mark removed text. Hover
a mark to see main's text. The Changes in the editor setting is now called
Changes in notes and covers both views.

## 0.0.10, 2026-12-21

Open notes in a linked worktree now mark what the branch changed since it
split from main. A green bar and tint mark new lines, a blue bar marks edited
lines with their new words highlighted, and a red notch marks removed lines.
Hover a mark to see main's text, with removed words struck through. Marks
follow your typing and cover rendered tables. In the main checkout they
compare with the last commit. Choose gutter marks only, or turn marks off,
with the Changes in the editor setting.

## 0.0.9, 2026-12-15

Keep the main checkout first and sort linked worktrees newest first by
creation time in the panel and pickers. Search the panel by branch, folder
path, last commit message, or the most-changed file when shown.

Open the list and switch worktrees while file changes load. Skip background
file scans when all switcher views are closed.

## 0.0.8, 2026-12-11

Add Worktree title and Worktree subtitle settings to choose what each
worktree row shows: branch name, most-changed file, last commit message,
folder name, or full folder path. The subtitle can also be hidden. Defaults
stay branch name and full path. Linked worktree rows now show when the
checkout was created, with the last commit age on hover.

## 0.0.7, 2026-10-27

Refresh matching Markdown notes in their existing editors during worktree
switches. Pause autosaves while paths change, restore cursor and scroll, and
keep the safe reopen path for other or incompatible file views. Remove the
workspace dimming during switches.

## 0.0.6, 2026-10-27

Keep matching file tabs open across manual and automatic worktree switches,
including their view settings and active tab. Close only tabs for files absent
from the destination. Remember the current layout so matching files can reopen
if Obsidian closes their tabs before a deleted-worktree switch runs.

## 0.0.5, 2026-10-26

Automatically switch to a surviving main or master worktree when the active
worktree is deleted, including when the panel is closed. Add a Main branch
setting to choose a different branch to switch to. Preserve the existing editor
buffer recovery and report when no suitable worktree is available.

## 0.0.4, 2026-10-21

Add the Worktree Switcher icon to the ribbon and panel tab. Rename the panel
command and ribbon tooltip to "Switch Worktrees".

## 0.0.3, 2026-10-21

Add a reproducible `npm run build` command for verification. Document the
filesystem access required to view and switch worktrees, save recovery files,
and refresh Obsidian's file tree.

## 0.0.2, 2026-10-21

Add an npm lockfile and attested release builds. Release assets now contain only
Obsidian's three installation files. Restrict previews to the selected worktree
and disable Git text-conversion commands when showing diffs.

## 0.0.1, 2026-10-21

Desktop beta. Switch between Git worktrees in the same Obsidian window, inspect
changed-file diffs, and preview Markdown. Requires Obsidian 1.14.4 or later.
