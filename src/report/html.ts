import { readFile } from "node:fs/promises";
import type {
  AggregatedResults,
  Episode,
  RetrospectiveReport,
} from "../types/index.js";
import { getMessageText } from "../parser/index.js";

/**
 * Render a RetrospectiveReport as an interactive HTML file.
 * Episode references become clickable, expanding to show the transcript segment.
 */
export function renderHtmlReport(
  report: RetrospectiveReport,
  results: AggregatedResults,
  episodes: Episode[]
): string {
  const episodeMap = new Map(episodes.map((ep) => [ep.id, ep]));

  // Build episode extract data for embedding
  const episodeExtracts = buildEpisodeExtracts(episodes);

  // Convert markdown sections to HTML with clickable episode refs
  const sectionsHtml = report.sections
    .map((section) => {
      const bodyHtml = markdownToHtml(section.content, episodeMap);
      return `<section>
  <h2>${escapeHtml(section.title)}</h2>
  ${bodyHtml}
</section>`;
    })
    .join("\n\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Retrospective Analysis Report — ${new Date(report.generated_at).toLocaleDateString()}</title>
  <style>
    :root {
      --bg: #0d1117;
      --surface: #161b22;
      --surface-hover: #1c2129;
      --border: #30363d;
      --text: #e6edf3;
      --text-muted: #8b949e;
      --accent: #58a6ff;
      --accent-dim: #1f6feb33;
      --green: #3fb950;
      --red: #f85149;
      --orange: #d29922;
      --purple: #bc8cff;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      max-width: 960px;
      margin: 0 auto;
      padding: 2rem 1.5rem;
    }
    h1 { font-size: 1.8rem; margin-bottom: 0.25rem; }
    h2 {
      font-size: 1.3rem;
      margin: 2.5rem 0 1rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid var(--border);
    }
    h3 { font-size: 1.05rem; margin: 1.5rem 0 0.5rem; color: var(--accent); }
    p, li { margin-bottom: 0.5rem; }
    ul { padding-left: 1.5rem; }
    .meta { color: var(--text-muted); font-size: 0.85rem; margin-bottom: 2rem; }
    strong { color: var(--text); }
    code {
      background: var(--surface);
      padding: 0.15em 0.4em;
      border-radius: 3px;
      font-size: 0.9em;
    }
    pre {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1rem;
      overflow-x: auto;
      margin: 0.75rem 0;
      font-size: 0.85rem;
    }
    pre code { background: none; padding: 0; }
    blockquote {
      border-left: 3px solid var(--border);
      padding-left: 1rem;
      color: var(--text-muted);
      margin: 0.75rem 0;
    }

    /* Episode reference links */
    .episode-ref {
      color: var(--accent);
      cursor: pointer;
      text-decoration: underline;
      text-decoration-style: dotted;
      text-underline-offset: 2px;
    }
    .episode-ref:hover {
      text-decoration-style: solid;
      background: var(--accent-dim);
      border-radius: 2px;
    }

    /* Episode extract panel */
    .episode-panel {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin: 0.75rem 0;
      overflow: hidden;
      max-height: 600px;
    }
    .episode-panel.open { display: block; }
    .episode-panel-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.75rem 1rem;
      background: var(--surface-hover);
      border-bottom: 1px solid var(--border);
      font-size: 0.85rem;
      color: var(--text-muted);
    }
    .episode-panel-close {
      cursor: pointer;
      color: var(--text-muted);
      background: none;
      border: none;
      font-size: 1.1rem;
      padding: 0 0.25rem;
    }
    .episode-panel-close:hover { color: var(--text); }
    .episode-panel-body {
      padding: 1rem;
      overflow-y: auto;
      max-height: 500px;
      font-size: 0.85rem;
    }
    .msg {
      margin-bottom: 0.75rem;
      padding: 0.5rem 0.75rem;
      border-radius: 6px;
    }
    .msg-human {
      background: #1a2332;
      border-left: 3px solid var(--accent);
    }
    .msg-assistant {
      background: #1a1d23;
      border-left: 3px solid var(--purple);
    }
    .msg-system {
      background: #1d1a14;
      border-left: 3px solid var(--orange);
    }
    .msg-role {
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
      color: var(--text-muted);
      margin-bottom: 0.25rem;
    }
    .msg-content {
      white-space: pre-wrap;
      word-break: break-word;
      font-family: 'SF Mono', Monaco, 'Cascadia Code', monospace;
      font-size: 0.8rem;
      line-height: 1.5;
    }
    .msg-index {
      float: right;
      font-size: 0.7rem;
      color: var(--text-muted);
    }
    .transcript-path {
      font-family: monospace;
      font-size: 0.75rem;
      color: var(--text-muted);
    }

    /* Confidence badges */
    .confidence-high { color: var(--green); }
    .confidence-medium { color: var(--orange); }
    .confidence-low { color: var(--red); }
  </style>
</head>
<body>
  <h1>Retrospective Analysis Report</h1>
  <p class="meta">Generated: ${new Date(report.generated_at).toLocaleDateString()} | Mode: ${report.mode}</p>

  ${sectionsHtml}

  <script>
    const episodes = ${JSON.stringify(episodeExtracts)};

    document.addEventListener('click', function(e) {
      const ref = e.target.closest('.episode-ref');
      if (!ref) return;

      const epId = ref.dataset.episodeId;
      const existing = document.getElementById('panel-' + epId);

      if (existing) {
        existing.classList.toggle('open');
        return;
      }

      const ep = episodes[epId];
      if (!ep) return;

      const panel = document.createElement('div');
      panel.id = 'panel-' + epId;
      panel.className = 'episode-panel open';

      const msgs = ep.messages.map(function(m) {
        return '<div class="msg msg-' + m.type + '">' +
          '<span class="msg-index">#' + m.index + '</span>' +
          '<div class="msg-role">' + m.type + '</div>' +
          '<div class="msg-content">' + escapeHtml(m.text) + '</div>' +
          '</div>';
      }).join('');

      panel.innerHTML =
        '<div class="episode-panel-header">' +
          '<span>' + epId + ' — ' + escapeHtml(ep.task) +
          ' <span class="transcript-path">(' + escapeHtml(ep.path) + ':' + ep.startLine + '-' + ep.endLine + ')</span></span>' +
          '<button class="episode-panel-close" onclick="this.closest(\\'.episode-panel\\').classList.remove(\\'.open\\')">&times;</button>' +
        '</div>' +
        '<div class="episode-panel-body">' + msgs + '</div>';

      ref.parentNode.insertBefore(panel, ref.nextSibling);
    });

    function escapeHtml(str) {
      var div = document.createElement('div');
      div.textContent = str;
      return div.innerHTML;
    }
  </script>
</body>
</html>`;
}

/**
 * Build episode extract data to embed in the HTML for client-side rendering.
 */
function buildEpisodeExtracts(
  episodes: Episode[]
): Record<
  string,
  {
    task: string;
    path: string;
    startLine: number;
    endLine: number;
    messages: Array<{ type: string; text: string; index: number }>;
  }
> {
  const extracts: Record<string, any> = {};

  for (const ep of episodes) {
    const messages = ep.messages.map((msg, i) => {
      const text = getMessageText(msg);
      // Truncate long messages for the HTML embed
      const truncated =
        text.length > 2000 ? text.slice(0, 2000) + "\n[... truncated]" : text;
      return {
        type: msg.type,
        text: truncated,
        index: ep.start_index + i,
      };
    });

    extracts[ep.id] = {
      task: ep.inferred_task,
      path: ep.transcript_path,
      startLine: ep.start_index + 1, // 1-based for display
      endLine: ep.end_index + 1,
      messages,
    };
  }

  return extracts;
}

/**
 * Convert markdown to HTML with episode references made clickable.
 * This is a minimal markdown converter — handles the patterns we generate.
 */
function markdownToHtml(
  md: string,
  episodeMap: Map<string, Episode>
): string {
  let html = escapeHtml(md);

  // Convert ### headings
  html = html.replace(/^### (.+)$/gm, "<h3>$1</h3>");

  // Convert **bold**
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

  // Convert *italic*
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");

  // Convert `code`
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");

  // Convert ```code blocks```
  html = html.replace(
    /```([\s\S]*?)```/g,
    "<pre><code>$1</code></pre>"
  );

  // Convert > blockquotes
  html = html.replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>");

  // Convert - list items
  html = html.replace(/^- (.+)$/gm, "<li>$1</li>");
  html = html.replace(/(<li>[\s\S]*?<\/li>)/g, "<ul>$1</ul>");
  // Clean up nested <ul> from consecutive items
  html = html.replace(/<\/ul>\s*<ul>/g, "");

  // Convert episode references to clickable spans
  // Pattern: "Episode <episode-id>"
  html = html.replace(
    /Episode\s+([\w-]+(?:-ep\d+[a-z]?))/g,
    (match, epId) => {
      if (episodeMap.has(epId)) {
        return `<span class="episode-ref" data-episode-id="${epId}">Episode ${epId}</span>`;
      }
      return match;
    }
  );

  // Convert double newlines to paragraphs
  html = html
    .split("\n\n")
    .map((block) => {
      block = block.trim();
      if (!block) return "";
      if (
        block.startsWith("<h") ||
        block.startsWith("<ul") ||
        block.startsWith("<pre") ||
        block.startsWith("<blockquote")
      ) {
        return block;
      }
      return `<p>${block}</p>`;
    })
    .join("\n");

  // Convert remaining single newlines within paragraphs to <br>
  html = html.replace(/([^>])\n([^<])/g, "$1<br>\n$2");

  return html;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
