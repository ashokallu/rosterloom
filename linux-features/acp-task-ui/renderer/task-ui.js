"use strict";

// The ACP task panel of the local conversation page: the entry point that
// opens the panel and the panel itself. The factory is injected into the
// bundle as it is, so it carries no imports and stays self-contained.

function acpTaskUiFactory() {
  "use strict";
  var ACTION_ID = "codex-acp-child-task";
  var PANEL_ATTR = "data-codex-acp-task-panel";
  var panelSeq = 0;
  var activePanel = null;

  // "claude" and "codex" are legacy short aliases for the registered
  // "claude-code" and "codex-acp" adapters. A record may still carry one, so
  // the direct-send surface displays the canonical name while every stored
  // identity, option value and request field keeps the recorded kind.
  function displayAgentKind(kind) {
    return kind === "claude" ? "claude-code" : kind === "codex" ? "codex-acp" : kind;
  }

  // Receipt and plan cards are prose, not host-verified decision state.
  // Decorate lists, inline prose and quoted receipts with the same card.
  // Clone inline DOM ranges so code spans and links retain their markup.
  function decorateClassificationReceipts(root) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    var paragraphs = [];
    if (typeof root.matches === "function" && root.matches("p")) paragraphs.push(root);
    root.querySelectorAll("p").forEach(function (p) { paragraphs.push(p); });
    var fields = ["Phase", "Work type/outcome", "Outcome", "Owner", "Allowed effects",
      "Excluded", "Risk", "Exit proof", "Next owner"];
    var accent = "#60a5fa";
    function inlineFieldRanges(p, text) {
      var prefix = "Classification receipt:";
      var base = text.indexOf(prefix);
      if (base < 0 || text.slice(0, base).trim()) return [];
      // Labels inside code or links are content, never receipt boundaries.
      var protectedRanges = [];
      var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (doc && typeof doc.createTreeWalker === "function") {
        var walker = doc.createTreeWalker(p, 4);
        var offset = 0;
        var node;
        while ((node = walker.nextNode())) {
          var length = node.textContent.length;
          var parent = node.parentElement;
          while (parent && parent !== p) {
            if (["CODE", "A", "PRE", "KBD", "SAMP"].includes(parent.tagName)) {
              protectedRanges.push([offset, offset + length]);
              break;
            }
            parent = parent.parentElement;
          }
          offset += length;
        }
      }
      var pattern = /\b(Phase|Work type\/outcome|Outcome|Owner|Allowed effects|Excluded|Risk|Exit proof|Next owner):\s*/g;
      pattern.lastIndex = base + prefix.length;
      var matches = [];
      var match;
      var lastOrder = -1;
      while ((match = pattern.exec(text))) {
        if (protectedRanges.some(function (range) {
          return match.index < range[1] && pattern.lastIndex > range[0];
        })) continue;
        var order = fields.indexOf(match[1]);
        if (order <= lastOrder) continue;
        matches.push({ label: match[1], start: match.index,
          valueStart: match.index + match[1].length + 1 });
        lastOrder = order;
      }
      return matches.length >= 2 && matches[0].label === "Phase" &&
        !text.slice(base + prefix.length, matches[0].start).trim() ? matches : [];
    }
    function cloneTextRange(p, start, end) {
      var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!doc || typeof doc.createRange !== "function" || typeof doc.createTreeWalker !== "function") {
        return doc?.createTextNode?.(p.textContent.slice(start, end)) || null;
      }
      var walker = doc.createTreeWalker(p, 4);
      var nodes = [];
      var next;
      while ((next = walker.nextNode())) nodes.push(next);
      function point(offset) {
        var position = 0;
        for (var i = 0; i < nodes.length; i++) {
          var length = nodes[i].textContent.length;
          if (offset <= position + length) return [nodes[i], offset - position];
          position += length;
        }
        return [nodes[nodes.length - 1], nodes[nodes.length - 1].textContent.length];
      }
      if (!nodes.length) return null;
      var from = point(start);
      var to = point(end);
      var range = doc.createRange();
      range.setStart(from[0], from[1]);
      range.setEnd(to[0], to[1]);
      return range.cloneContents();
    }
    function revealList(list) {
      if (list?.dataset?.codexClassificationList !== "v4") return;
      list.style.cssText = list.dataset.codexClassificationBaseStyle || "";
      delete list.dataset.codexClassificationList;
      delete list.dataset.codexClassificationBaseStyle;
    }
    function restoreQuote(p) {
      var quote = p._codexReceiptQuote;
      if (quote && quote._codexReceiptOwner === p) {
        quote.style.cssText = quote.dataset.codexReceiptQuoteBaseStyle || "";
        delete quote.dataset.codexReceiptQuoteBaseStyle;
        delete quote._codexReceiptOwner;
      }
      delete p._codexReceiptQuote;
    }
    function flattenQuote(p, parts) {
      var quote = p.parentElement;
      var children = Array.from(quote?.children || []);
      if (quote?.tagName?.toLowerCase() !== "blockquote" || children.length !== parts.length + 1 ||
          children[0] !== p || parts.some(function (part, index) { return children[index + 1] !== part; })) return;
      if (quote._codexReceiptOwner && quote._codexReceiptOwner !== p) return;
      if (!quote._codexReceiptOwner) {
        quote.dataset.codexReceiptQuoteBaseStyle = quote.style.cssText;
        quote.style.cssText += ";border:0;margin:0;padding:0;background:none;color:inherit";
        quote._codexReceiptOwner = p;
      }
      p._codexReceiptQuote = quote;
    }
    function revealParagraphs(p) {
      (p._codexReceiptParagraphs || []).forEach(function (part) {
        part.style.cssText = part.dataset.codexReceiptParagraphBaseStyle || "";
        delete part.dataset.codexReceiptParagraphBaseStyle;
      });
      delete p._codexReceiptParagraphs;
    }
    function hideParagraphs(p, parts) {
      p._codexReceiptParagraphs = parts;
      parts.forEach(function (part) {
        part.dataset.codexReceiptParagraphBaseStyle = part.style.cssText;
        part.style.cssText += ";display:none";
      });
    }
    function restoreReceipt(p, list) {
      if (p.dataset.codexClassificationReceipt === "v4") {
        var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
        if (doc && p.shadowRoot) p.shadowRoot.replaceChildren(doc.createElement("slot"));
        p.style.cssText = p.dataset.codexClassificationBaseStyle || "";
        delete p.dataset.codexClassificationReceipt;
        delete p.dataset.codexClassificationBaseStyle;
      }
      revealParagraphs(p);
      restoreQuote(p);
      revealList(list);
    }
    function restoreRoundPlan(p, list) {
      ["codexRoundPlan", "codexApprovalPlan", "codexApprovalOutcome"].forEach(function (family) {
        if (p.dataset[family + "Receipt"] !== "v1") return;
        var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
        if (doc && p.shadowRoot) p.shadowRoot.replaceChildren(doc.createElement("slot"));
        p.style.cssText = p.dataset[family + "BaseStyle"] || "";
        delete p.dataset[family + "Receipt"];
        delete p.dataset[family + "BaseStyle"];
      });
      [p._codexRoundPlanList, list].forEach(function (part) {
        if (part?.dataset?.codexRoundPlanList !== "v1" ||
            (part._codexRoundPlanOwner && part._codexRoundPlanOwner !== p)) return;
        part.style.cssText = part.dataset.codexRoundPlanBaseStyle || "";
        delete part.dataset.codexRoundPlanList;
        delete part.dataset.codexRoundPlanBaseStyle;
        delete part._codexRoundPlanOwner;
      });
      delete p._codexRoundPlanList;
      if (p.dataset.codexClassificationReceipt !== "v4") restoreQuote(p);
    }
    function protectedPlanText(p, end, includeLists) {
      var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!doc || typeof doc.createTreeWalker !== "function") return false;
      var walker = doc.createTreeWalker(p, 4);
      var offset = 0;
      var node;
      while ((node = walker.nextNode()) && offset < end) {
        var length = node.textContent.length;
        var parent = node.parentElement;
        while (length && parent && parent !== p) {
          if (["CODE", "A", "PRE", "KBD", "SAMP"].includes(parent.tagName) ||
              (includeLists && ["UL", "OL"].includes(parent.tagName))) return true;
          parent = parent.parentElement;
        }
        offset += length;
      }
      return false;
    }
    function clonePlanValue(li, start) {
      var doc = li.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!li.cloneNode || !doc?.createRange || !doc?.createTreeWalker || !doc?.createDocumentFragment) {
        return cloneTextRange(li, start, li.textContent.length);
      }
      // Clone the whole row before removing its label. A text-only Range can
      // omit a surrounding code/link node or the final nested list wrapper.
      var copy = li.cloneNode(true);
      if (start) {
        var walker = doc.createTreeWalker(copy, 4);
        var offset = 0;
        var node;
        while ((node = walker.nextNode())) {
          var length = node.textContent.length;
          if (start <= offset + length) {
            var range = doc.createRange();
            range.setStart(copy, 0);
            range.setEnd(node, start - offset);
            range.deleteContents();
            break;
          }
          offset += length;
        }
      }
      var fragment = doc.createDocumentFragment();
      while (copy.firstChild) fragment.appendChild(copy.firstChild);
      return fragment;
    }
    function renderCard(p, rows, title, family, version) {
      var doc = p.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!doc || typeof p.attachShadow !== "function") return false;
      var shadow = p.shadowRoot;
      if (shadow && p.dataset.codexClassificationOwned !== "v4" &&
          p.dataset.codexRoundPlanOwned !== "v1" && p.dataset.codexApprovalPlanOwned !== "v1" &&
          p.dataset.codexApprovalOutcomeOwned !== "v1") return false;
      if (!shadow) {
        shadow = p.attachShadow({ mode: "open" });
      }
      p.dataset[family + "Owned"] = version;
      if (p.dataset[family + "Receipt"] !== version) {
        p.dataset[family + "BaseStyle"] = p.style.cssText;
        p.dataset[family + "Receipt"] = version;
        p.style.cssText += ";margin:12px 0;padding:12px 14px;border:1px solid color-mix(in srgb," + accent +
          " 42%,Canvas);border-radius:9px;background:color-mix(in srgb," + accent +
          " 9%,Canvas);color:CanvasText;font-weight:400;line-height:1.55;overflow-wrap:anywhere";
      }
      var heading = doc.createElement("strong");
      heading.textContent = title;
      heading.style.cssText = "display:block;margin-bottom:6px";
      var children = [heading];
      rows.forEach(function (field) {
        var row = doc.createElement("span");
        row.style.cssText = "display:block;padding:3px 0;font-weight:400";
        if (field.label) {
          var key = doc.createElement("strong");
          key.textContent = field.label + ":";
          row.appendChild(key);
        }
        if (field.value) row.appendChild(field.value);
        children.push(row);
      });
      shadow.replaceChildren.apply(shadow, children);
      return true;
    }
    function renderReceipt(p, rows) {
      return renderCard(p, rows, "Classification receipt:", "codexClassification", "v4");
    }
    var planTypes = [
      { title: "ACP round plan:", family: "codexRoundPlan", labels: ["objective", "council this turn",
        "shape", "shape, and why this one", "who gets what, and why", "assignments", "order",
        "reply required", "replies required", "what each reply must contain",
        "what finishes this round", "completion", "bounds"] },
      { title: "Approval plan:", family: "codexApprovalPlan", labels: ["decision", "purpose", "objective",
        "action", "requested action", "scope", "approval requested", "limits", "bounds", "excluded", "evidence"] },
      { title: "Approval outcome:", family: "codexApprovalOutcome", labels: ["decision", "status", "result",
        "scope", "artifact", "artifact digest"] }
    ];
    function renderRoundPlan(p, list, inlineRows, planType) {
      var items = Array.from(list?.children || []);
      var anchored = false;
      var rows = inlineRows || items.map(function (li) {
        if (li.tagName?.toLowerCase() !== "li") return null;
        var raw = li.textContent;
        var match = /^\s*([^:]+):/.exec(raw);
        var label = match?.[1].trim();
        if (!label || protectedPlanText(li, match[0].length, true)) {
          return { value: clonePlanValue(li, 0) };
        }
        if (planType.labels.includes(label.toLowerCase())) anchored = true;
        return { label: label, value: clonePlanValue(li, match[0].length) };
      });
      if (!rows.length || (!inlineRows && !anchored) || rows.some(function (row) { return !row; })) return false;
      if (!renderCard(p, rows, planType.title, planType.family, "v1")) return false;
      if (list && list.dataset.codexRoundPlanList !== "v1") {
        list.dataset.codexRoundPlanBaseStyle = list.style.cssText;
        list.dataset.codexRoundPlanList = "v1";
        list.style.cssText += ";display:none";
      }
      if (list) {
        p._codexRoundPlanList = list;
        list._codexRoundPlanOwner = p;
      }
      flattenQuote(p, list ? [list] : []);
      return true;
    }
    var quotes = new Set();
    if (root.tagName?.toLowerCase() === "blockquote") quotes.add(root);
    paragraphs.forEach(function (p) {
      if (p.parentElement?.tagName?.toLowerCase() === "blockquote") quotes.add(p.parentElement);
    });
    quotes.forEach(function (quote) {
      var owner = quote._codexReceiptOwner;
      if (owner && quote.children[0] !== owner) {
        restoreReceipt(owner, owner.nextElementSibling);
        restoreRoundPlan(owner, owner.nextElementSibling);
      }
    });
    paragraphs.forEach(function (p) {
      var content = p.textContent.trim();
      var list = p.nextElementSibling;
      if (p._codexRoundPlanList && p._codexRoundPlanList !== list) restoreRoundPlan(p);
      if (p.isConnected === false) {
        restoreReceipt(p, list);
        restoreRoundPlan(p, list);
        return;
      }
      var planType = planTypes.find(function (type) { return content.startsWith(type.title); });
      var planHeading = planType && !protectedPlanText(p, p.textContent.indexOf(planType.title) + planType.title.length, false);
      if (planType && planTypes.some(function (type) {
        return type !== planType && p.dataset[type.family + "Receipt"] === "v1";
      })) restoreRoundPlan(p, list);
      if (planHeading && content === planType.title && list?.tagName?.toLowerCase() === "ul") {
        restoreReceipt(p, list);
        if (!renderRoundPlan(p, list, null, planType)) restoreRoundPlan(p, list);
        return;
      }
      if (planHeading && content.length > planType.title.length) {
        restoreReceipt(p, list);
        if (list?.dataset?.codexRoundPlanList === "v1") restoreRoundPlan(p, list);
        var start = p.textContent.indexOf(planType.title) + planType.title.length;
        if (!renderRoundPlan(p, null, [{ label: planType.family === "codexApprovalOutcome" ? "Result" : "Plan",
          value: cloneTextRange(p, start, p.textContent.length) }], planType))
          restoreRoundPlan(p, list);
        return;
      }
      restoreRoundPlan(p, list);
      revealParagraphs(p);
      restoreQuote(p);
      if (content === "Classification receipt:" && list?.tagName?.toLowerCase() === "ul") {
        var items = Array.from(list.children || []);
        var validItems = [];
        var invalid = !items.length;
        items.forEach(function (li, index) {
          if (li.tagName?.toLowerCase() !== "li") { invalid = true; return; }
          var text = li.textContent.trim();
          if (fields.some(function (key) { return text.startsWith(key + ":"); })) {
            validItems.push(li);
          } else if (index !== items.length - 1 ||
              !fields.some(function (key) { return (key + ":").startsWith(text); })) {
            invalid = true;
          }
        });
        if (invalid || !validItems.length ||
            !validItems[0].textContent.trim().startsWith("Phase:")) {
          restoreReceipt(p, list);
          return;
        }
        var listRows = validItems.map(function (li) {
          var raw = li.textContent;
          var label = fields.find(function (key) { return raw.trim().startsWith(key + ":"); });
          var start = raw.indexOf(label + ":") + label.length + 1;
          return { label: label, value: cloneTextRange(li, start, raw.length) };
        });
        if (renderReceipt(p, listRows)) {
          if (list.dataset.codexClassificationList !== "v4") {
            list.dataset.codexClassificationBaseStyle = list.style.cssText;
            list.dataset.codexClassificationList = "v4";
            list.style.cssText += ";display:none";
          }
          flattenQuote(p, [list]);
        }
        return;
      }
      if (content === "Classification receipt:" && p.parentElement?.tagName?.toLowerCase() === "blockquote") {
        var parts = Array.from(p.parentElement.children || []).slice(1);
        var quoteRows = parts.map(function (part) {
          if (part.tagName?.toLowerCase() !== "p") return null;
          var raw = part.textContent;
          var label = fields.find(function (key) { return raw.trim().startsWith(key + ":"); });
          if (!label) return null;
          var start = raw.indexOf(label + ":") + label.length + 1;
          return { label: label, value: cloneTextRange(part, start, raw.length) };
        });
        var lastText = parts.at(-1)?.textContent?.trim() || "";
        if (quoteRows.length && !quoteRows.at(-1) && parts.at(-1)?.tagName?.toLowerCase() === "p" &&
            fields.some(function (key) { return (key + ":").startsWith(lastText); })) quoteRows.pop();
        if (p.parentElement.children[0] !== p || !quoteRows.length ||
            quoteRows[0]?.label !== "Phase" || quoteRows.some(function (row) { return !row; }) ||
            !renderReceipt(p, quoteRows)) {
          restoreReceipt(p, list);
          return;
        }
        hideParagraphs(p, parts);
        flattenQuote(p, parts);
        return;
      }
      if (!content.startsWith("Classification receipt:")) {
        restoreReceipt(p, list);
        return;
      }
      var raw = p.textContent;
      var inline = inlineFieldRanges(p, raw);
      if (!inline.length) {
        var bodyStart = raw.indexOf("Classification receipt:") + "Classification receipt:".length;
        if (!raw.slice(bodyStart).trim()) restoreReceipt(p, list);
        else if (renderReceipt(p, [{ value: cloneTextRange(p, bodyStart, raw.length) }])) {
          revealList(list);
          flattenQuote(p, []);
        }
        return;
      }
      revealList(list);
      if (renderReceipt(p, inline.map(function (field, index) {
        return { label: field.label, value: cloneTextRange(p, field.valueStart,
          index + 1 < inline.length ? inline[index + 1].start : raw.length) };
      }))) flattenQuote(p, []);
    });
  }

  function watchClassificationReceipts() {
    if (typeof document === "undefined" || !document) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", watchClassificationReceipts, { once: true });
      return;
    }
    if (typeof document.querySelectorAll !== "function" || typeof MutationObserver !== "function") return;
    decorateClassificationReceipts(document.body);
    var pending = new Set();
    var scheduled = false;
    new MutationObserver(function (records) {
      records.forEach(function (record) {
        var node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        // Text being typed is never a receipt, so composer edits cost nothing here.
        if (node && typeof node.closest === "function" &&
            node.closest("[data-acp-task-id],[data-acp-turn-picker],[data-acp-workbench-scroll]," +
              "textarea,[contenteditable]:not([contenteditable=false])")) return;
        if (record.type === "childList") {
          record.addedNodes.forEach(function (added) {
            if (added.nodeType === 1) {
              pending.add(added);
              if (added.tagName?.toLowerCase() === "ul" &&
                  added.previousElementSibling?.tagName?.toLowerCase() === "p") {
                pending.add(added.previousElementSibling);
              }
            }
          });
          Array.from(record.removedNodes || []).forEach(function (removed) {
            if (removed.nodeType === 1) pending.add(removed);
          });
          // Any sibling insertion/removal can break or restore heading/list
          // adjacency, including a separator that is neither a list nor text.
          var previous = record.previousSibling;
          while (previous && previous.nodeType !== 1) previous = previous.previousSibling;
          if (previous?.tagName?.toLowerCase() === "p") pending.add(previous);
          var next = record.nextSibling;
          while (next && next.nodeType !== 1) next = next.nextSibling;
          if (next?._codexRoundPlanOwner) pending.add(next._codexRoundPlanOwner);
        }
        if (node) {
          var quote = node.tagName?.toLowerCase() === "blockquote" ? node :
            (typeof node.closest === "function" ? node.closest("blockquote") : null);
          if (quote?.tagName?.toLowerCase() === "blockquote") pending.add(quote);
          var list = typeof node.closest === "function" ? node.closest("ul") : null;
          while (list) {
            if (list.previousElementSibling?.tagName?.toLowerCase() === "p") {
              pending.add(list.previousElementSibling);
            }
            list = typeof list.parentElement?.closest === "function" ? list.parentElement.closest("ul") : null;
          }
          var paragraph = node.tagName?.toLowerCase() === "p" ? node :
            (typeof node.closest === "function" ? node.closest("p") : null);
          if (paragraph) pending.add(paragraph);
        }
      });
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(function () {
        scheduled = false;
        pending.forEach(function (root) { decorateClassificationReceipts(root); });
        pending.clear();
      });
    }).observe(document.body, { childList: true, characterData: true, subtree: true });
  }

  function readBridge() {
    try {
      var bridge = globalThis.__codexLinuxAcpTaskUiBridge;
      return bridge !== null && typeof bridge === "object" ? bridge : null;
    } catch (err) {
      return null;
    }
  }

  function readMarkdown() {
    try {
      var markdown = globalThis.__codexLinuxAcpMarkdown;
      return markdown && typeof markdown.render === "function" ? markdown : null;
    } catch (err) {
      return null;
    }
  }

  function copyOriginalText(value, status) {
    function done(copied) {
      status.setAttribute("data-acp-severity", copied ? "success" : "error");
      setText(status, copied ? "Copied to clipboard." : "Clipboard access failed; nothing was copied.");
    }
    function fallback() {
      var focused = null;
      try { focused = document.activeElement; } catch (err) { }
      var input = makeEl("textarea", null, null);
      input.value = value;
      input.style.cssText = "position:fixed;left:-10000px;top:-10000px";
      document.body.appendChild(input);
      try { input.select(); } catch (err) { }
      var copied = false;
      try { copied = document.execCommand("copy") === true; } catch (err) { }
      try { input.remove(); } catch (err) { }
      try { if (focused && focused.focus) focused.focus(); } catch (err) { }
      done(copied);
    }
    if (typeof value !== "string" || !value) {
      status.setAttribute("data-acp-severity", "error");
      setText(status, "Nothing to copy.");
      return;
    }
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(value).then(function () { done(true); }, fallback);
        return;
      }
    } catch (err) { }
    fallback();
  }

  // Display ONLY host-admitted entries. There is deliberately no hard-coded
  // provider/kind list: the host decides eligibility (initially OpenCode,
  // later Claude/Grok/Pi or others). Malformed entries are dropped.
  function admittedAgents() {
    var bridge = readBridge();
    if (!bridge) return { hasBridge: false, agents: [], hasSend: false, unavailable: null };
    var raw = bridge.eligibleAgents;
    var agents = [];
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        var entry = raw[i];
        if (
          entry !== null &&
          typeof entry === "object" &&
          typeof entry.kind === "string" &&
          entry.kind !== "" &&
          typeof entry.label === "string" &&
          entry.label !== ""
        ) {
          var caps = entry.capabilities !== null && typeof entry.capabilities === "object"
            ? entry.capabilities : {};
          agents.push({ kind: entry.kind, label: entry.label, capabilities: {
            readOnly: caps.readOnly === true,
            isolatedWorktree: caps.isolatedWorktree === true,
            currentBranch: caps.currentBranch === true,
          } });
        }
      }
    }
    return {
      hasBridge: true,
      agents: agents,
      hasSend: typeof bridge.send === "function",
      hasList: typeof bridge.list === "function",
      hasRead: typeof bridge.read === "function",
      hasCancel: typeof bridge.cancel === "function",
      unavailable:
        typeof bridge.unavailableReason === "string" &&
        bridge.unavailableReason.trim() !== ""
          ? bridge.unavailableReason.trim()
          : null,
    };
  }

  function getState() {
    var info = admittedAgents();
    if (!info.hasBridge) return { available: false, reason: "no-host-bridge" };
    if (info.unavailable)
      return { available: false, reason: "host-unavailable", detail: info.unavailable };
    if (info.agents.length === 0)
      return { available: false, reason: "no-eligible-agent" };
    return {
      available: true,
      eligibleAgents: info.agents.map(function (entry) {
        return { kind: entry.kind, label: entry.label };
      }),
      hasSend: info.hasSend,
      hasList: info.hasList,
      hasRead: info.hasRead,
      hasCancel: info.hasCancel,
      targetModes: ["read-only", "isolated-worktree", "current-branch"],
    };
  }

  function setText(node, text) {
    // textContent only: provider/host text is never injected as HTML.
    node.textContent = text === null || typeof text === "undefined" ? "" : String(text);
  }

  function makeEl(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var key in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
        var value = attrs[key];
        if (key === "style" && value !== null && typeof value === "object") {
          for (var prop in value) {
            if (Object.prototype.hasOwnProperty.call(value, prop))
              node.style[prop] = value[prop];
          }
        } else if (key.substring(0, 2) === "on" && typeof value === "function") {
          node[key.toLowerCase()] = value;
        } else if (typeof value === "boolean") {
          if (value) node.setAttribute(key, "");
          else node.removeAttribute(key);
          try {
            node[key] = value;
          } catch (err) {
            // Attribute state already set; ignore property failures.
          }
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    if (text !== null && typeof text !== "undefined") setText(node, text);
    return node;
  }

  function optId(value) {
    return typeof value === "string" && value !== "" ? value : null;
  }

  function actorName(actor) {
    if (actor === "user") return "User";
    if (actor === "codex") return "Codex";
    if (actor === "agent") return "Agent";
    return null;
  }

  function validCallActivity(entry) {
    if (!entry || typeof entry !== "object" ||
        (entry.actor !== "codex" && entry.actor !== "user") ||
        entry.method !== "session/prompt" || !optId(entry.messageId) || !optId(entry.at)) return null;
    var stages = ["recorded", "adapter-invoked", "local-write-complete", "local-write-unconfirmed", "response-observed", "complete", "failed-unconfirmed", "failed-after-response"];
    if (stages.indexOf(entry.stage) === -1) return null;
    return {
      messageId: entry.messageId,
      actor: entry.actor,
      method: entry.method,
      stage: entry.stage,
      at: entry.at,
      sourceTurnId: optId(entry.sourceTurnId),
      sourceCallId: optId(entry.sourceCallId),
      agent: optId(entry.agent),
      requestedModel: optId(entry.requestedModel),
      requestedEffort: optId(entry.requestedEffort),
      runTarget: optId(entry.runTarget),
      error: optId(entry.error),
      transportRequestId: Number.isSafeInteger(entry.transportRequestId) && entry.transportRequestId >= 0
        ? entry.transportRequestId : null,
      transportObservedAt: optId(entry.transportObservedAt),
      transportResult: entry.transportResult === "callback-timeout" || entry.transportResult === "callback-error"
        ? entry.transportResult : null,
      prelaunchInterrupted: entry.stage === "failed-unconfirmed" && entry.prelaunchInterrupted === true,
    };
  }

  function callRoute(activity) {
    return activity.actor === "codex" ? "Codex tool path" : "Owner direct-message path";
  }

  function callStage(stage) {
    if (stage === "recorded") return "Prompt recorded locally; ACP delivery unconfirmed";
    if (stage === "adapter-invoked") return "ACP adapter invoked; transport write and agent receipt unconfirmed";
    if (stage === "local-write-complete") return "Local ACP stdin write completed; agent receipt unconfirmed";
    if (stage === "local-write-unconfirmed") return "Local ACP write callback unconfirmed; this does not prove a failed send";
    if (stage === "response-observed") return "Agent response observed";
    if (stage === "complete") return "Adapter operation settled; check child status and preceding stages for delivery evidence";
    if (stage === "failed-after-response") return "Agent response observed; later persistence or cleanup failed";
    if (stage === "failed-unconfirmed") return "Failed before agent response; ACP delivery unconfirmed";
    return "Stage not reported";
  }

  function callMeta(activity, fallbackAgent) {
    return callRoute(activity) + " → " + (activity.agent || displayAgentKind(fallbackAgent) || "agent not reported") +
      " · " + activity.method + " · " + (activity.prelaunchInterrupted
        ? "Interrupted before provider contact; prompt not dispatched" : callStage(activity.stage)) +
      " · " + activity.at +
      " · Requested model/effort: " +
      (activity.requestedModel && activity.requestedEffort
        ? activity.requestedModel + " / " + activity.requestedEffort : "not reported") +
      " · Run target: " + (activity.runTarget || "not reported");
  }

  // Normalized token usage for one child task.
  //
  // Two tiers stay apart. The agent-reported pair comes from the ACP
  // `usage_update` notification, whose meaning is agent-defined: Claude Code
  // reports the turn total, Codex ACP reports the last request total, AGY
  // reports a context delta. The bucket fields come from the agent's own
  // session artifact and are normalized across agents.
  //
  // Every bucket is validated on its own. A bucket the agent never reported
  // stays absent and is never rendered as zero.
  function validUsageTokens(value, agentKind) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    var buckets = ["agentReportedTokens", "agentReportedWindowTokens", "inputTokens",
      "outputTokens", "reasoningTokens", "cacheReadTokens", "cacheWriteTokens"];
    var out = {};
    var present = false;
    var oldClaudeArtifact = agentKind === "claude-code" && value.method !== "claude-request-ref-v1" &&
      typeof value.source === "string" && value.source.includes("agent-artifact");
    var oldMcodeArtifact = agentKind === "mcode" && value.method !== "mcode-request-sum-v1" &&
      typeof value.source === "string" && value.source.includes("agent-artifact");
    for (var i = 0; i < buckets.length; i++) {
      var count = value[buckets[i]];
      if (oldClaudeArtifact && i >= 2) count = null;
      if (oldMcodeArtifact && ["reasoningTokens", "cacheReadTokens"].includes(buckets[i])) count = null;
      if (typeof count === "number" && isFinite(count) && count >= 0) {
        out[buckets[i]] = count;
        present = true;
      } else out[buckets[i]] = null;
    }
    if (!present) return null;
    out.source = value.source === "acp-usage-update" || value.source === "agent-artifact" ||
      value.source === "acp-usage-update+agent-artifact" || value.source === "agent-session" ? value.source : null;
    if (["claude-request-ref-v1", "mcode-request-sum-v1"].includes(value.method)) out.method = value.method;
    out.observedAt = typeof value.observedAt === "string" && value.observedAt.length > 0
      ? value.observedAt : null;
    return out;
  }

  // The in-progress measurement of a running turn.
  //
  // It is a partial view of the same tier the settled record holds, so it is
  // validated on its own and never merged into the settled one.
  function validUsageLive(value, agentKind) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    var tokens = value.tokens ? validUsageTokens(value.tokens, agentKind) : null;
    var speed = value.speed ? validUsageSpeed(value.speed, agentKind) : null;
    if (!tokens && !speed) return null;
    return { tokens: tokens, speed: speed, observedAt: optId(value.observedAt) };
  }

  // The measurement the panel shows for one child.
  //
  // The in-progress measurement is current only while it is newer than the
  // settled observation; once the turn settles, the settled measurement is
  // the newer observation and takes its place. A partial measurement
  // therefore never replaces a settled one that observed the same moment.
  function currentUsage(item) {
    var settledTokens = item && item.usageTokens ? item.usageTokens : null;
    var settledSpeed = item && item.usageSpeed ? item.usageSpeed : null;
    var live = item && item.usageLive ? item.usageLive : null;
    function newer(partial, settled) {
      if (!partial) return false;
      var partialAt = partial.observedAt || (live && live.observedAt);
      var partialTime = partialAt ? Date.parse(partialAt) : NaN;
      var settledTime = settled && settled.observedAt ? Date.parse(settled.observedAt) : NaN;
      return isFinite(partialTime) && (!isFinite(settledTime) || partialTime > settledTime);
    }
    var tokensLive = !!live && newer(live.tokens, settledTokens);
    var speedLive = !!live && newer(live.speed, settledSpeed);
    return { tokens: tokensLive ? live.tokens : settledTokens, speed: speedLive ? live.speed : settledSpeed,
      tokensLive: tokensLive, speedLive: speedLive, live: tokensLive || speedLive };
  }


  function compactTokens(value) {
    if (typeof value !== "number" || !isFinite(value) || value < 0) return null;
    if (value < 1000) return String(value);
    // The unit is chosen after rounding so a value never renders as 1000k or
    // 1000M at the boundary.
    if (value < 9950) return (value / 1000).toFixed(1) + "k";
    if (value < 999500) return Math.round(value / 1000) + "k";
    if (value < 9950000) return (value / 1000000).toFixed(1) + "M";
    if (value < 999500000) return Math.round(value / 1000000) + "M";
    return (value / 1000000000).toFixed(1) + "B";
  }

  // One accent per token metric.
  //
  // The panel already tints its own accents with
  // `color-mix(in srgb,<accent> 65%,CanvasText)`, so these stay legible in
  // both themes instead of hard-coding one theme's colour. Each metric keeps
  // its own accent so the numbers stay separable at a glance.
  function tokenMetricColors() {
    return {
      input: "color-mix(in srgb,#60a5fa 65%,CanvasText)",
      output: "color-mix(in srgb,#4ade80 65%,CanvasText)",
      reasoning: "color-mix(in srgb,#c084fc 65%,CanvasText)",
      cacheRead: "color-mix(in srgb,#22d3ee 65%,CanvasText)",
      cacheWrite: "color-mix(in srgb,#2dd4bf 65%,CanvasText)",
      cacheShare: "color-mix(in srgb,#fbbf24 65%,CanvasText)",
      speed: "color-mix(in srgb,#f472b6 65%,CanvasText)",
      // The request duration and the context window are their own metrics,
      // not token buckets, so each keeps an accent of its own.
      requestTime: "color-mix(in srgb,#fb923c 65%,CanvasText)",
      context: "color-mix(in srgb,#818cf8 65%,CanvasText)"
    };
  }

  // The request-rate summary keeps one accent of its own: it measures the
  // child's own requests and is not one of the token buckets.
  var SPEED_COLOR = tokenMetricColors().speed;

  // Cache-read share of the reported prompt.
  //
  // The canonical definition lives in host-usage-tokens.mjs (`cacheReadShare`):
  // cache-read tokens over the reported input buckets, including cache writes. It is
  // repeated here because this factory is serialized into the preview page and
  // cannot import a module.
  //
  // The share stays absent when the uncached input or the cache read was never
  // reported, and when the denominator is zero.
  function cacheReadShare(value) {
    if (!value || typeof value !== "object") return null;
    var cacheRead = value.cacheReadTokens;
    var input = value.inputTokens;
    if (typeof cacheRead !== "number" || !isFinite(cacheRead) || cacheRead < 0) return null;
    if (typeof input !== "number" || !isFinite(input) || input < 0) return null;
    var cacheWrite = value.cacheWriteTokens;
    var denominator = cacheRead + input +
      (typeof cacheWrite === "number" && isFinite(cacheWrite) && cacheWrite >= 0 ? cacheWrite : 0);
    if (denominator <= 0) return null;
    return (cacheRead / denominator) * 100;
  }

  // Full label/value rows for the expanded child detail panel.
  //
  // Each row carries its own metric accent. The agent-reported pair stays in
  // the panel's neutral tone: it is a different evidence tier, not a measured
  // breakdown.
  function tokenUsageRows(value) {
    if (!value) return [];
    var rows = [];
    var colors = tokenMetricColors();
    var add = function (label, count, color) {
      var formatted = compactTokens(count);
      if (formatted !== null) rows.push({ label: label, value: formatted, color: color });
    };
    var completeInput = [value.inputTokens, value.cacheReadTokens, value.cacheWriteTokens].every(function (count) {
      return typeof count === "number" && isFinite(count) && count >= 0;
    });
    add(completeInput ? "Input total" : "Uncached input", completeInput
      ? value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens : value.inputTokens, colors.input);
    add("Output", value.outputTokens, colors.output);
    add("Reasoning", value.reasoningTokens, colors.reasoning);
    add("Cache read", value.cacheReadTokens, colors.cacheRead);
    var share = cacheReadShare(value);
    if (share !== null) {
      rows.push({ label: "Cache read %", value: share.toFixed(1) + "%", color: colors.cacheShare });
    }
    add("Cache write", value.cacheWriteTokens, colors.cacheWrite);
    add("Tokens reported", value.agentReportedTokens, null);
    add("Reported window", value.agentReportedWindowTokens, null);
    return rows;
  }

  // One rate, rendered with the precision it carries.
  function formatSpeed(value) {
    if (typeof value !== "number" || !isFinite(value) || value <= 0) return null;
    if (value < 10) return value.toFixed(2) + " tok/s";
    if (value < 100) return value.toFixed(1) + " tok/s";
    return Math.round(value) + " tok/s";
  }

  // The request-rate rows of the expanded child detail.
  //
  // This is a request rate, not a decode rate: the measured window includes
  // time to first token, provider queueing and any tool time between the
  // agent's own recorded events.
  //
  // The numerator is every token the model generated in that window. A
  // provider that counts its reasoning inside its output count already
  // carries it there; a store that reports the two separately has them
  // added, so the label says generation rather than visible output.
  function speedDetailRows(value) {
    if (!value || typeof value !== "object") return [];
    var rows = [];
    var mean = formatSpeed(value.meanTokensPerSecond);
    var median = formatSpeed(value.medianTokensPerSecond);
    var estimate = ["claude-request-ref-v1", "mcode-broker-v1", "qwen-broker-v1", "pi-request-duration-v1", "agy-step-generation-window-v1", "muse-request-duration-v1", "mimo-request-duration-v1", "codex-request-window-v1", "vibe-turn-window-v1"].includes(value.method) ? " (estimated)" : "";
    if (mean !== null) rows.push({ label: "Generation speed mean" + estimate, value: mean, color: SPEED_COLOR });
    if (median !== null) rows.push({ label: "Generation speed median" + estimate, value: median, color: SPEED_COLOR });
    // The non-reasoning rate is reported only where the route states how its
    // reasoning count relates to its output count. It is a rate of generated
    // output, not of visible text.
    var nonReasoningMean = formatSpeed(value.meanNonReasoningTokensPerSecond);
    var nonReasoningMedian = formatSpeed(value.medianNonReasoningTokensPerSecond);
    if (nonReasoningMean !== null) rows.push({ label: "Non-reasoning speed mean" + estimate, value: nonReasoningMean, color: SPEED_COLOR });
    if (nonReasoningMedian !== null) rows.push({ label: "Non-reasoning speed median" + estimate, value: nonReasoningMedian, color: SPEED_COLOR });
    if (Number.isSafeInteger(value.nonReasoningRequestCount) && value.nonReasoningRequestCount > 0) {
      rows.push({ label: "Non-reasoning timed requests", value: String(value.nonReasoningRequestCount), color: null });
    }
    if (Number.isSafeInteger(value.requestCount) && value.requestCount > 0) {
      rows.push({ label: value.method === "agy-step-generation-window-v1" ? "Timed steps" : value.method === "vibe-turn-window-v1" ? "Timed turns" : "Timed requests", value: String(value.requestCount), color: null });
    }
    return rows;
  }

  // The request-rate summary the host recorded for one child.
  //
  // A malformed rate is dropped, never repaired: a repaired rate would be a
  // number nobody measured.
  function validUsageSpeed(value, agentKind) {
    if (!value || typeof value !== "object") return null;
    if (agentKind === "claude-code" && value.method !== "claude-request-ref-v1") return null;
    if (agentKind === "mcode" && value.method !== "mcode-broker-v1") return null;
    if (agentKind === "qwen-code" && value.method !== "qwen-broker-v1") return null;
    if (agentKind === "pi" && value.method !== "pi-request-duration-v1") return null;
    if (agentKind === "agy" && value.method !== "agy-step-generation-window-v1") return null;
    if (agentKind === "codex-acp" && value.method !== "codex-request-window-v1") return null;
    if (agentKind === "vibe" && value.method !== "vibe-turn-window-v1") return null;
    var mean = typeof value.meanTokensPerSecond === "number" && isFinite(value.meanTokensPerSecond) &&
      value.meanTokensPerSecond >= 0 ? value.meanTokensPerSecond : null;
    var median = typeof value.medianTokensPerSecond === "number" && isFinite(value.medianTokensPerSecond) &&
      value.medianTokensPerSecond >= 0 ? value.medianTokensPerSecond : null;
    var count = Number.isSafeInteger(value.requestCount) && value.requestCount >= 0 ? value.requestCount : null;
    if (mean === null && median === null && count === null) return null;
    // The non-reasoning split travels only where the route states how its
    // reasoning count relates to its output count. A malformed rate is
    // dropped, never repaired.
    var nonReasoningMean = typeof value.meanNonReasoningTokensPerSecond === "number" && isFinite(value.meanNonReasoningTokensPerSecond) &&
      value.meanNonReasoningTokensPerSecond >= 0 ? value.meanNonReasoningTokensPerSecond : null;
    var nonReasoningMedian = typeof value.medianNonReasoningTokensPerSecond === "number" && isFinite(value.medianNonReasoningTokensPerSecond) &&
      value.medianNonReasoningTokensPerSecond >= 0 ? value.medianNonReasoningTokensPerSecond : null;
    var nonReasoningCount = Number.isSafeInteger(value.nonReasoningRequestCount) && value.nonReasoningRequestCount >= 0
      ? value.nonReasoningRequestCount : null;
    return { meanTokensPerSecond: mean, medianTokensPerSecond: median, requestCount: count,
      observedAt: optId(value.observedAt),
      ...(nonReasoningMean === null ? {} : { meanNonReasoningTokensPerSecond: nonReasoningMean }),
      ...(nonReasoningMedian === null ? {} : { medianNonReasoningTokensPerSecond: nonReasoningMedian }),
      ...(nonReasoningCount === null ? {} : { nonReasoningRequestCount: nonReasoningCount }),
      ...(["claude-request-ref-v1", "mcode-broker-v1", "qwen-broker-v1", "pi-request-duration-v1", "agy-step-generation-window-v1", "muse-request-duration-v1", "mimo-request-duration-v1", "codex-request-window-v1", "vibe-turn-window-v1"].includes(value.method) ? { method: value.method } : {}) };
  }

  // Host-admitted child summary. Every identity field is validated before
  // display; malformed entries are dropped, never repaired or fabricated.
  function validChildSummary(entry, expectedParentTaskId) {
    if (entry === null || typeof entry !== "object") return null;
    var childId = optId(entry.childId);
    var parentTaskId = optId(entry.parentTaskId);
    var agentKind = optId(entry.agentKind);
    var targetMode = optId(entry.targetMode);
    var status = optId(entry.status);
    if (
      !childId ||
      !parentTaskId ||
      parentTaskId !== expectedParentTaskId ||
      !agentKind ||
      (targetMode !== "read-only" && targetMode !== "isolated-worktree" && targetMode !== "current-branch") ||
      !status
    ) return null;
    return {
      childId: childId,
      parentTaskId: parentTaskId,
      agentKind: agentKind,
      targetMode: targetMode,
      status: status,
      label: typeof entry.label === "string" && entry.label.trim() && entry.label.trim().length <= 160
        ? entry.label.trim() : null,
      reopenedFromChildId: optId(entry.reopenedFromChildId),
      target: typeof entry.target === "string" && entry.target.startsWith("/") ? entry.target : null,
      branch: optId(entry.branch),
      sourcePath: entry.worktree && typeof entry.worktree === "object" &&
        typeof entry.worktree.sourcePath === "string" && entry.worktree.sourcePath.startsWith("/")
        ? entry.worktree.sourcePath : null,
      createdAt: optId(entry.createdAt),
      usageUsd: typeof entry.usageUsd === "number" && isFinite(entry.usageUsd) && entry.usageUsd >= 0 ? entry.usageUsd : null,
      usageSource: entry.usageSource === "provider-reported" || entry.usageSource === "estimated" ? entry.usageSource : null,
      usageObservedAt: optId(entry.usageObservedAt),
      usageTokens: validUsageTokens(entry.usageTokens, agentKind),
      usageSpeed: validUsageSpeed(entry.usageSpeed, agentKind),
      usageLive: validUsageLive(entry.usageLive, agentKind),
      modelId: optId(entry.modelId),
      effortId: typeof entry.effortId === "string" && entry.effortId.length <= 256 ? entry.effortId : null,
      council: entry.council && entry.council.version === 1 && Array.isArray(entry.council.assignments) && entry.council.assignments.length <= 64 ? entry.council : null,
      catalogRevision: typeof entry.catalogRevision === "string" && /^[0-9a-f]{64}$/.test(entry.catalogRevision) ? entry.catalogRevision : null,
      runtimeRevision: typeof entry.runtimeRevision === "string" && /^[0-9a-f]{64}$/.test(entry.runtimeRevision) ? entry.runtimeRevision : null,
      observedModelId: optId(entry.observedModelId),
      observedEffortId: optId(entry.observedEffortId),
      progress: entry.progress && typeof entry.progress === "object" &&
        (entry.progress.kind === "tool-call" || entry.progress.kind === "status") &&
        typeof entry.progress.title === "string" && entry.progress.title.length > 0
        ? { kind: entry.progress.kind, title: entry.progress.title.slice(0, 160),
          status: typeof entry.progress.status === "string" ? entry.progress.status.slice(0, 40) : null,
          observedAt: optId(entry.progress.observedAt) } : null,
      lastActivity: validCallActivity(entry.lastActivity),
    };
  }

  function validChildMessage(entry) {
    if (entry === null || typeof entry !== "object") return null;
    if (actorName(entry.actor) === null || !optId(entry.messageId)) return null;
    if (typeof entry.text !== "string") return null;
    return {
      messageId: optId(entry.messageId),
      actor: entry.actor,
      text: entry.text,
      createdAt:
        typeof entry.createdAt === "string" ||
        typeof entry.createdAt === "number"
          ? entry.createdAt
          : null,
    };
  }

  // Durable conversation for read(). Requires a validated child identity
  // plus a messages array; malformed messages are dropped. usageUsd is
  // kept only as an observed finite non-negative number, never invented.
  function validChildDetail(result, expectedParentTaskId, expectedChildId) {
    if (result === null || typeof result !== "object") return null;
    var child = result.child;
    if (child === null || typeof child !== "object") return null;
    var summary = validChildSummary(child, expectedParentTaskId);
    if (!summary || summary.childId !== expectedChildId) return null;
    if (!Array.isArray(child.messages)) return null;
    var messages = [];
    for (var i = 0; i < child.messages.length; i++) {
      var msg = validChildMessage(child.messages[i]);
      if (msg) messages.push(msg);
    }
    summary.messages = messages;
    summary.invalidMessages = child.messages.length - messages.length;
    if (child.turnControls && typeof child.turnControls === "object") {
      var turnMessageId = optId(child.turnControls.messageId);
      summary.turnControls = {
        messageId: turnMessageId,
        interrupting: child.turnControls.interrupting === true,
        steer: !!turnMessageId && child.turnControls.steer === true,
        interrupt: !!turnMessageId && child.turnControls.interrupt === true,
      };
    }
    summary.activity = [];
    if (Array.isArray(child.activity)) {
      summary.activityOmitted = Math.max(0, child.activity.length - 200);
      for (var j = summary.activityOmitted; j < child.activity.length; j++) {
        var activity = validCallActivity(child.activity[j]);
        if (activity) summary.activity.push(activity);
      }
    } else summary.activityOmitted = 0;
    return summary;
  }

  function formatCost(usageUsd) {
    if (usageUsd === null) return null;
    try {
      if (usageUsd > 0 && usageUsd < 0.0001) return "<$0.0001";
      return "$" + usageUsd.toFixed(4);
    } catch (err) {
      return null;
    }
  }

  function deepseekCostEstimate(item) {
    var tokens = item && item.usageTokens;
    if (!item || item.agentKind !== "deepseek" ||
        !tokens || typeof tokens.source !== "string" || !tokens.source.includes("agent-artifact") ||
        ![tokens.inputTokens, tokens.outputTokens, tokens.cacheReadTokens].every(function (n) { return Number.isSafeInteger(n) && n >= 0; }) ||
        tokens.cacheWriteTokens != null && tokens.cacheWriteTokens !== 0) return null;
    var rates = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"].includes(item.modelId)
      ? { input: 0.15, cache: 0.003, output: 0.60, since: "2026-09-10T04:00:00Z" }
      : item.modelId === "deepseek-v4-pro"
        ? { input: 0.66, cache: 0.022, output: 1.98, since: "2026-11-05T00:00:00Z" } : null;
    if (!rates) return null;
    var low = (tokens.inputTokens * rates.input + tokens.cacheReadTokens * rates.cache + tokens.outputTokens * rates.output) / 1000000;
    var begin = Date.parse(item.createdAt), end = Date.parse(tokens.observedAt);
    if (Number.isFinite(begin) && begin < Date.parse(rates.since)) return null;
    var uncertain = !Number.isFinite(begin) || !Number.isFinite(end) || end < begin || end - begin > 7 * 86400000;
    if (!uncertain) {
      for (var day = Math.floor(begin / 86400000) * 86400000; day <= end; day += 86400000) {
        var weekday = new Date(day).getUTCDay();
        if (weekday === 0 || weekday === 6) continue;
        if ((begin < day + 4 * 3600000 && end >= day + 3600000) ||
            (begin < day + 10 * 3600000 && end >= day + 6 * 3600000)) { uncertain = true; break; }
      }
    }
    return { low: low, high: uncertain ? low * 2 : low };
  }

  function displayDetailCost(detail) {
    var cost = formatCost(detail.usageUsd);
    if (cost !== null) return cost + (detail.usageSource ? " (" + detail.usageSource + ")" : "");
    var estimate = deepseekCostEstimate(detail);
    if (!estimate) return "not reported";
    var dollars = function (value) { return value > 0 && value < 0.0001 ? "<$0.0001" : "$" + value.toFixed(4); };
    return dollars(estimate.low) + (estimate.high === estimate.low ? "" : "–" + dollars(estimate.high)) + " estimated";
  }

  function progressText(progress, childStatus) {
    if (childStatus === "running" && progress && progress.status === "idle") {
      if (/^Agent turn failed/.test(progress.title || "")) return progress.title;
      return "session open · waiting for follow-up" + (progress.observedAt ? " at " + progress.observedAt : "");
    }
    if (!progress) return "not reported";
    return progress.title + (progress.status ? " (" + progress.status + ")" : "") +
      (progress.observedAt ? " at " + progress.observedAt : "");
  }

  function childStatusText(item) {
    // Match the activity cards' retained-failed-turn decision so the detail
    // view and the panel summary never report different "failed" states for
    // the same child. This factory only sees the host's authoritative fields
    // when the read route supplies them, so both shapes are accepted here.
    if (item && (item.turnStatus === "failed" || item.needsAttention === true)) return "failed turn · session retained";
    if (item && item.phaseScope === "prompt" && item.phase === "failed" &&
        item.phaseTerminalCause !== "cancelled") return "failed turn · session retained";
    return item.status === "running" && item.progress && item.progress.status === "idle"
      ? "session open · waiting for follow-up" : item.status;
  }

  function describeSendBlock(info, selection) {
    if (!info.hasBridge)
      return "ACP agents are not connected. The host has not provided an ACP bridge, so child tasks are unavailable.";
    if (info.unavailable)
      return "ACP agents are not connected: " + info.unavailable;
    if (info.agents.length === 0)
      return "No eligible ACP agents were admitted by the host.";
    if (!info.hasSend)
      return "Send is unavailable: the host bridge provides no send method.";
    if (!selection.agentKind) return "Choose an agent to continue.";
    if (!info.agents.some(function (entry) { return entry.kind === selection.agentKind; }))
      return "This agent is no longer eligible to receive messages.";
    if (selection.councilSelected !== true)
      return "Select this agent in the ACP council before sending a direct message.";
    if (!selection.agentConfig) return "Select this agent, its model, and reasoning effort in the ACP access picker above before sending.";
    if (!selection.message) return "Write a message to the agent first.";
    if (!selection.targetMode) return "Choose a run target.";
    if (selection.targetMode === "isolated-worktree" && !selection.sourceCheckout)
      return "Choose the source checkout to copy for this isolated worktree.";
    if (selection.targetMode === "current-branch" && !selection.ack)
      return "Confirm direct-branch mode to continue.";
    return "";
  }

  function openPanel(conversationId, entryButton) {
    if (
      typeof document === "undefined" ||
      !document ||
      !document.createElement ||
      !document.body
    ) {
      return { opened: false, reason: "no-document" };
    }
    var taskKey = conversationId === null || typeof conversationId === "undefined"
      ? null : String(conversationId);
    if (activePanel) {
      if (activePanel.taskKey === taskKey && activePanel.dialog.isConnected) {
        try { activePanel.heading.focus(); } catch (err) { }
        return { opened: true, focused: true, workflowReadiness: activePanel.workflowReadiness, getWorkflowReadiness: activePanel.getWorkflowReadiness };
      }
      activePanel.close(false);
    }
    var info = admittedAgents();
    var opener = null;
    try {
      opener = entryButton && entryButton.isConnected ? entryButton : document.activeElement;
    } catch (err) {
      opener = null;
    }
    panelSeq += 1;
    var seq = panelSeq;
    var id = function (name) {
      return "codex-acp-" + name + "-" + seq;
    };

    var dlg = makeEl(
      "dialog",
      { "aria-labelledby": id("heading") },
      null
    );
    dlg.setAttribute(PANEL_ATTR, "open");
    var style = makeEl("style", null,
      // The app paints its own overlays up to --max-app-overlay-z-index, so a
      // floating panel at z-index:100 sits under them: a transparent overlay
      // over the top-right corner takes the pointer events aimed at this
      // panel's Close button while the panel still looks reachable. Sit one
      // level above whatever the app declares.
      "dialog[" + PANEL_ATTR + "]{position:fixed;top:4rem;right:1rem;left:auto;" +
      "margin:0;z-index:calc(var(--max-app-overlay-z-index,2147480000) + 1);" +
      "width:min(30rem,calc(100vw - 2rem));" +
      "max-height:calc(100vh - 5rem);overflow:auto;box-sizing:border-box;" +
      "padding:1.1rem 1.25rem;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);" +
      "border-radius:12px;background:Canvas;color:CanvasText;color-scheme:light dark;" +
      "box-shadow:0 16px 48px rgba(0,0,0,.28);font:inherit;line-height:1.4}" +
      "dialog[" + PANEL_ATTR + "] button,dialog[" + PANEL_ATTR + "] select," +
      "dialog[" + PANEL_ATTR + "] textarea,dialog[" + PANEL_ATTR + "] input[type=text]{font:inherit;color:inherit;box-sizing:border-box}" +
      "dialog[" + PANEL_ATTR + "] button{min-height:36px;padding:7px 12px;" +
      "border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:8px;" +
      "background:color-mix(in srgb,CanvasText 7%,Canvas);cursor:pointer}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-presets]{display:flex;flex-wrap:wrap;gap:8px}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-presets] button{width:auto;min-height:42px;line-height:1.2;border-radius:999px;padding-inline:14px}" +
      "dialog[" + PANEL_ATTR + "] button:disabled{opacity:.48;cursor:not-allowed}" +
      "dialog[" + PANEL_ATTR + "] button:focus-visible,dialog[" + PANEL_ATTR + "] select:focus-visible," +
      "dialog[" + PANEL_ATTR + "] textarea:focus-visible,dialog[" + PANEL_ATTR + "] input:focus-visible{" +
      "outline:2px solid Highlight;outline-offset:2px}" +
      "dialog[" + PANEL_ATTR + "] select,dialog[" + PANEL_ATTR + "] textarea,dialog[" + PANEL_ATTR + "] input[type=text]{" +
      "display:block;width:100%;padding:9px 10px;border:1px solid color-mix(in srgb,CanvasText 30%,transparent);" +
      "border-radius:8px;background:Canvas}" +
      "dialog[" + PANEL_ATTR + "] select:disabled{opacity:.55}" +
      // Same official 26.915 form-control reset as the picker stylesheet above.
      // The reset selects `input`, so it erases radios exactly as it erases
      // checkboxes: the Run target group is three unclassed radios. Every
      // scoped stylesheet in this feature restores both types together, so a
      // control added to a panel that happens to inject only one of them today
      // cannot reintroduce this.
      "dialog[" + PANEL_ATTR + "] input[type=checkbox],dialog[" + PANEL_ATTR + "] input[type=radio]{appearance:auto;border:initial;border-radius:initial;background-color:initial;flex:none;width:auto;height:auto;margin:0}" +
      "dialog[" + PANEL_ATTR + "] input[type=text]{appearance:auto}" +
      "dialog[" + PANEL_ATTR + "] select{appearance:auto}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-primary]{width:100%;min-height:42px;" +
      "font-weight:650;background:CanvasText;color:Canvas;border-color:CanvasText}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-primary]:disabled{" +
      "background:color-mix(in srgb,CanvasText 15%,Canvas);color:color-mix(in srgb,CanvasText 50%,Canvas);" +
      "border-color:color-mix(in srgb,CanvasText 12%,Canvas)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-notice]{padding:10px 12px;border-radius:8px;" +
      "background:color-mix(in srgb,CanvasText 7%,Canvas)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-actions]{display:flex;gap:8px;flex-wrap:wrap}" +
      "dialog[" + PANEL_ATTR + "] details{border-top:1px solid color-mix(in srgb,CanvasText 16%,transparent);" +
      "margin-top:16px;padding-top:12px}" +
      "dialog[" + PANEL_ATTR + "] summary{cursor:pointer;font-weight:600}" +
      "dialog[" + PANEL_ATTR + "]{--acp-status-error:color-mix(in srgb,var(--text-danger,#dc2626) 82%,CanvasText);" +
      "--acp-status-success:var(--text-success,color-mix(in srgb,#16a34a 85%,CanvasText));" +
      "--acp-status-warning:var(--text-warning,color-mix(in srgb,#d97706 85%,CanvasText))}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-severity=error]{color:var(--acp-status-error);font-weight:600}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-severity=success]{color:var(--acp-status-success)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-severity=warning]{color:var(--acp-status-warning)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-label]{color:light-dark(#465263,#abb8c8)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=blue]{color:light-dark(#1256a0,#79b8ff)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=teal]{color:light-dark(#08736e,#67d4c5)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=purple]{color:light-dark(#7137a5,#c3a2ff)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=green]{color:light-dark(#13743c,#62d990)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=warning]{color:light-dark(#975000,#ffc26b)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-detail-tone=error]{color:light-dark(#b91c1c,#ff8585)}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-assignment-severity=error]{" +
      "border:1px solid color-mix(in srgb,var(--acp-status-error) 45%,transparent);" +
      "background:color-mix(in srgb,var(--acp-status-error) 7%,Canvas);border-radius:6px;padding:5px}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-auth-expiry=\"soon\"]{color:var(--acp-status-warning);font-weight:600}" +
      "dialog[" + PANEL_ATTR + "] [data-acp-auth-expiry=\"expired\"]{color:var(--acp-status-error);font-weight:600}" +
      "dialog[" + PANEL_ATTR + "] [hidden]{display:none!important}"
    );
    dlg.appendChild(style);

    var headerRow = makeEl("div", null, null);
    headerRow.style.display = "flex";
    headerRow.style.alignItems = "center";
    headerRow.style.justifyContent = "space-between";
    headerRow.style.gap = "1rem";
    var heading = makeEl(
      "h2",
      { id: id("heading"), tabindex: "-1", "data-acp-autofocus": "true" },
      "ACP agents"
    );
    heading.style.marginTop = "0";
    heading.style.marginBottom = "0";
    heading.style.fontSize = "1.05rem";
    headerRow.appendChild(heading);
    var closeBtn = makeEl("button", { type: "button", "aria-label": "Close ACP panel" }, "Close");
    headerRow.appendChild(closeBtn);
    dlg.appendChild(headerRow);

    var convoLine = makeEl("p", null, null);
    convoLine.style.fontSize = "0.85rem";
    setText(
      convoLine,
      conversationId === null ||
        typeof conversationId === "undefined" ||
        conversationId === ""
        ? "Current task"
        : "Task: " + String(conversationId)
    );
    dlg.appendChild(convoLine);

    var status = makeEl(
      "p",
      { "aria-live": "polite", "data-acp-notice": "" },
      null
    );
    status.id = id("availability");
    status.style.margin = "0 0 1rem";
    dlg.appendChild(status);

    // Phase 5B Council activity availability band: the explicitly opened
    // panel shows enabled availability separately from duties, assignments
    // and usage (B02). Read-only projection only; opening the panel never
    // dispatches work (B11).
    var councilHost = globalThis.__codexLinuxAcpCouncilActivityView || null;
    if (councilHost && typeof councilHost.mountPanelAvailability === "function") {
      var councilBandRoot = makeEl("div", { "data-acp-council-activity-band": "" }, null);
      dlg.appendChild(councilBandRoot);
      var councilBand = councilHost.mountPanelAvailability(councilBandRoot, {
        conversationId: taskKey,
        host: globalThis.__codexLinuxAcpTaskUiBridge || null,
        doc: document
      });
      if (councilBand && typeof councilBand.release === "function") {
        dlg.addEventListener("close", function () {
          try { councilBand.release(); } catch (err) { }
        }, { once: true });
      }
    }

    var optics = makeEl("section", { "aria-label": "ACP client calls" }, null);
    optics.style.border = "1px solid color-mix(in srgb,CanvasText 20%,transparent)";
    optics.style.borderRadius = "8px";
    optics.style.padding = "9px 10px";
    var opticsHeading = makeEl("h3", null, "ACP client calls");
    opticsHeading.style.fontSize = "0.95rem";
    opticsHeading.style.margin = "0 0 0.3rem";
    optics.appendChild(opticsHeading);
    var opticsHint = makeEl("p", null,
      "Local host records for this task only. A stored prompt or adapter invocation is not proof of ACP transport delivery or agent receipt. Snapshot only; Refresh to update.");
    opticsHint.style.fontSize = "0.8rem";
    opticsHint.style.margin = "0 0 0.5rem";
    optics.appendChild(opticsHint);
    var opticsStatus = makeEl("p", { "aria-live": "polite" }, "Loading ACP child activity…");
    opticsStatus.style.fontSize = "0.82rem";
    optics.appendChild(opticsStatus);
    var opticsCards = makeEl("div", null, null);
    opticsCards.style.display = "grid";
    opticsCards.style.gap = "8px";
    optics.appendChild(opticsCards);
    var opticsRefreshBtn = makeEl("button", { type: "button" }, "Refresh ACP calls");
    opticsRefreshBtn.style.marginTop = "0.5rem";
    optics.appendChild(opticsRefreshBtn);
    var opticsDetail = makeEl("section", { "aria-label": "ACP child call activity" }, null);
    opticsDetail.style.marginTop = "0.8rem";
    opticsDetail.hidden = true;
    var opticsDetailHeading = makeEl("h4", { tabindex: "-1" }, "Selected child activity");
    opticsDetail.appendChild(opticsDetailHeading);
    var opticsDetailMeta = makeEl("p", null, null);
    opticsDetailMeta.style.fontSize = "0.82rem";
    opticsDetailMeta.style.overflowWrap = "anywhere";
    opticsDetail.appendChild(opticsDetailMeta);
    var opticsTimeline = makeEl("ol", { "aria-label": "ACP call stages" }, null);
    opticsTimeline.style.paddingLeft = "1.2rem";
    opticsTimeline.style.fontSize = "0.82rem";
    opticsDetail.appendChild(opticsTimeline);
    opticsDetail.appendChild(makeEl("h4", null, "Stored child messages"));
    var opticsMessageStatus = makeEl("p", { "aria-live": "polite" }, null);
    opticsMessageStatus.style.fontSize = "0.82rem";
    opticsDetail.appendChild(opticsMessageStatus);
    var opticsMessageNav = makeEl("div", { "data-acp-actions": "" }, null);
    var olderMessagesBtn = makeEl("button", { type: "button" }, "Older messages");
    var newerMessagesBtn = makeEl("button", { type: "button" }, "Newer messages");
    opticsMessageNav.appendChild(olderMessagesBtn);
    opticsMessageNav.appendChild(newerMessagesBtn);
    opticsDetail.appendChild(opticsMessageNav);
    var opticsMessages = makeEl("ul", null, null);
    opticsMessages.style.paddingLeft = "1.2rem";
    opticsMessages.style.fontSize = "0.82rem";
    opticsDetail.appendChild(opticsMessages);
    optics.appendChild(opticsDetail);
    // Child history and call optics live in the task's ACP activity row.

    var pickerHeading = makeEl("h3", null, "Codex access for the next prompt");
    pickerHeading.style.fontSize = "0.9rem";
    pickerHeading.style.margin = "0 0 0.4rem";
    dlg.appendChild(pickerHeading);
    var sharedPicker = makeEl("div", null, null);
    dlg.appendChild(sharedPicker);
    var pickerFallback = makeEl("p", null, "Open the task composer to select ACP agents for the next prompt. No ACP access is granted from this panel alone.");
    pickerFallback.style.fontSize = "0.82rem";
    dlg.appendChild(pickerFallback);
    var releasePicker = null;
    function syncPicker() {
      var controller = null;
      try { controller = globalThis.__codexLinuxAcpTurnPicker; } catch (err) { }
      var present = taskKey && controller && typeof controller.hasTaskComposer === "function" &&
        controller.hasTaskComposer(taskKey);
      if (!present) {
        if (typeof releasePicker === "function") releasePicker();
        releasePicker = null;
        sharedPicker.replaceChildren();
        pickerFallback.hidden = false;
      } else if (!releasePicker && typeof controller.mountTaskPicker === "function") {
        releasePicker = controller.mountTaskPicker(taskKey, sharedPicker);
        pickerFallback.hidden = typeof releasePicker === "function";
      }
    }

    var directHeading = makeEl("h3", null, "Direct message to an agent");
    directHeading.style.fontSize = "0.9rem";
    directHeading.style.margin = "1rem 0 0.4rem";
    dlg.appendChild(directHeading);
    var agentModelRow = makeEl("div", null, null);
    agentModelRow.style.cssText = "display:flex;gap:0.75rem;flex-wrap:wrap;margin:0 0 1rem";
    var agentField = makeEl("div", null, null);
    agentField.style.cssText = "flex:1 1 12rem;min-width:0";
    var agentLabel = makeEl("label", { for: id("agent") }, "Agent for this direct message");
    agentField.appendChild(agentLabel);
    var agentSelect = makeEl("select", { id: id("agent") }, null);
    agentSelect.style.margin = "0.3rem 0 0";
    agentSelect.style.width = "100%";
    agentSelect.appendChild(makeEl("option", { value: "" }, "Select an ACP council agent first"));
    agentSelect.disabled = true;
    agentField.appendChild(agentSelect);
    agentModelRow.appendChild(agentField);
    var modelField = makeEl("div", null, null);
    modelField.style.cssText = "flex:1 1 12rem;min-width:0";
    var modelLabel = makeEl("label", { for: id("model") }, "Model / effort");
    modelField.appendChild(modelLabel);
    var modelSelect = makeEl("select", { id: id("model") }, null);
    modelSelect.style.margin = "0.3rem 0 0";
    modelSelect.style.width = "100%";
    modelSelect.appendChild(makeEl("option", { value: "" }, "Choose an agent first"));
    modelSelect.disabled = true;
    modelField.appendChild(modelSelect);
    agentModelRow.appendChild(modelField);
    dlg.appendChild(agentModelRow);
    var requireAgentChoice = false;
    var agentAvailability = makeEl("p", { "aria-live": "polite" }, null);
    agentAvailability.style.fontSize = "0.82rem";
    agentAvailability.style.margin = "-0.6rem 0 0.8rem";
    agentAvailability.hidden = true;
    dlg.appendChild(agentAvailability);
    var modelNote = makeEl("p", { "aria-live": "polite" }, null);
    modelNote.style.fontSize = "0.82rem";
    modelNote.style.margin = "-0.6rem 0 0.8rem";
    modelNote.hidden = true;
    dlg.appendChild(modelNote);

    function selectedCouncilKinds() {
      var controller = null;
      try { controller = globalThis.__codexLinuxAcpTurnPicker; } catch (err) { }
      if (!taskKey || !controller || typeof controller.getSelectedAgentKinds !== "function") return [];
      var selected = controller.getSelectedAgentKinds(taskKey);
      return Array.isArray(selected) ? selected.filter(function (kind) {
        return typeof kind === "string";
      }) : [];
    }

    function syncAgentOptions() {
      info = admittedAgents();
      var prior = agentSelect.value;
      var selected = new Set(selectedCouncilKinds());
      var removed = (prior && !selected.has(prior)) ||
        (childId !== null && loadedChild && !selected.has(loadedChild.agentKind));
      if (removed) {
        releaseChildBinding(true);
        prior = "";
        requireAgentChoice = true;
      }
      var available = info.agents.filter(function (entry) { return selected.has(entry.kind); });
      var missing = Array.from(selected).filter(function (kind) {
        return !info.agents.some(function (entry) { return entry.kind === kind; });
      });
      var bridge = readBridge();
      var inventory = bridge && Array.isArray(bridge.agents) ? bridge.agents : [];
      var missingLabels = missing.map(function (kind) {
        var row = inventory.find(function (entry) { return entry && entry.kind === kind; });
        var label = row && typeof row.label === "string" ? row.label : kind;
        var reason = row && typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : null;
        return label + (reason ? " (" + reason + ")" : "");
      });
      agentAvailability.hidden = missingLabels.length === 0;
      setText(agentAvailability, missingLabels.length
        ? "Selected council agent unavailable for direct messages: " + missingLabels.join("; ")
        : "");
      var boundKind = childId !== null && loadedChild ? loadedChild.agentKind : null;
      while (agentSelect.firstChild) agentSelect.removeChild(agentSelect.firstChild);
      agentSelect.value = "";
      if (available.length === 0) {
        agentSelect.appendChild(makeEl("option", { value: "" },
          info.agents.length === 0 ? "None available" : "Select an ACP council agent first"));
        agentSelect.disabled = true;
        syncModelOptions();
        return;
      }
      agentSelect.appendChild(makeEl("option", { value: "" }, boundKind
        ? "Choose a selected council agent to start another child"
        : "Choose a selected council agent"));
      for (var i = 0; i < available.length; i++) {
        var optionLabel = available[i].label +
          (boundKind === available[i].kind ? " — active child" : "");
        agentSelect.appendChild(makeEl("option", { value: available[i].kind }, optionLabel));
      }
      agentSelect.disabled = false;
      if (boundKind && available.some(function (entry) { return entry.kind === boundKind; }))
        agentSelect.value = boundKind;
      else if (!boundKind && available.some(function (entry) { return entry.kind === prior; }))
        agentSelect.value = prior;
      else if (!boundKind && !requireAgentChoice && available.length === 1)
        agentSelect.value = available[0].kind;
      syncModelOptions();
    }

    // Null means the mounted picker predates the choices API; the panel
    // then keeps its primary-only behavior and hides the dropdown.
    function councilModelChoices(kind) {
      var controller = null;
      try { controller = globalThis.__codexLinuxAcpTurnPicker; } catch (err) { }
      if (!taskKey || !kind || !controller || typeof controller.getModelChoices !== "function") return null;
      var choices = null;
      try { choices = controller.getModelChoices(taskKey, kind); } catch (err) { return null; }
      if (!Array.isArray(choices)) return [];
      return choices.filter(function (entry) {
        return entry && typeof entry.modelId === "string" && typeof entry.effortId === "string";
      }).map(function (entry) { return { modelId: entry.modelId, effortId: entry.effortId }; });
    }

    function modelChoiceValue(tuple) { return JSON.stringify([tuple.modelId, tuple.effortId]); }

    function selectedModelTuple() {
      try {
        var parsed = JSON.parse(modelSelect.value || "");
        if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string")
          return { modelId: parsed[0], effortId: parsed[1] };
      } catch (err) { }
      return null;
    }

    function sameTuple(left, right) {
      return !!left && !!right && left.modelId === right.modelId && left.effortId === right.effortId;
    }

    // The dropdown lists only this agent's council-selected choices from
    // the already-loaded catalog snapshot. Reading or changing it never
    // refreshes the catalog and never prepares a grant; Send revalidates
    // the exact tuple through the picker. A bound session keeps showing
    // its original tuple; picking another one starts a new draft.
    function syncModelOptions() {
      var prior = selectedModelTuple();
      var kind = agentSelect.value || (loadedChild && loadedChild.agentKind) || null;
      var bound = childId !== null && loadedChild && loadedChild.childId === childId
        ? { modelId: loadedChild.modelId, effortId: loadedChild.effortId } : null;
      var choices = kind ? councilModelChoices(kind) : null;
      while (modelSelect.firstChild) modelSelect.removeChild(modelSelect.firstChild);
      modelSelect.value = "";
      if (choices === null) {
        // No agent yet: keep the disabled placeholder visible. An agent
        // with a picker that predates the choices API keeps primary-only
        // behavior and hides the field.
        modelField.hidden = !!kind;
        modelSelect.disabled = true;
        modelSelect.appendChild(makeEl("option", { value: "" }, "Choose an agent first"));
        modelNote.hidden = true;
        setText(modelNote, "");
        return;
      }
      modelField.hidden = false;
      var options = choices.slice();
      if (bound && bound.modelId && bound.effortId &&
          !options.some(function (entry) { return sameTuple(entry, bound); }))
        options.unshift(bound);
      if (options.length === 0) {
        modelSelect.appendChild(makeEl("option", { value: "" }, kind
          ? "Select a model and effort in the council picker" : "Choose an agent first"));
        modelSelect.disabled = true;
      } else {
        options.forEach(function (entry) {
          var label = entry.modelId + " / " + entry.effortId +
            (sameTuple(entry, bound) ? " — this session" : "");
          modelSelect.appendChild(makeEl("option", { value: modelChoiceValue(entry) }, label));
        });
        modelSelect.disabled = false;
        var wanted = bound && bound.modelId ? bound : prior;
        var hit = wanted && options.find(function (entry) { return sameTuple(entry, wanted); });
        modelSelect.value = modelChoiceValue(hit || options[0]);
      }
      var note = bound
        ? "This session stays on " + (bound.modelId || "its model") + " / " +
          (bound.effortId || "its effort") + ". Choosing another model starts a new session."
        : "";
      modelNote.hidden = !note;
      setText(modelNote, note);
    }

    function onModelChange() {
      if (childId !== null && loadedChild && loadedChild.childId === childId) {
        var chosen = selectedModelTuple();
        var bound = { modelId: loadedChild.modelId, effortId: loadedChild.effortId };
        if (!sameTuple(chosen, bound)) {
          releaseChildBinding(false);
          showSendOutcome("New child draft with " +
            (chosen ? chosen.modelId + " / " + chosen.effortId : "another model") +
            ". The previous child remains open on its original model and is available in ACP activity.", false);
          syncAgentOptions();
          loadList();
        }
      }
      refresh();
    }

    var msgLabel = makeEl("label", { for: id("message") }, "Message to agent");
    dlg.appendChild(msgLabel);
    var msg = makeEl(
      "textarea",
      {
        id: id("message"),
        rows: "4",
        placeholder: "Describe the child task for the agent.",
      },
      null
    );
    msg.style.margin = "0.3rem 0 1rem";
    dlg.appendChild(msg);
    // The session slash menu fills this composer only; the panel's normal
    // Send or Queue follow-up control still owns dispatch. Commands and
    // input hints are scoped to the exact session this composer continues.
    var slashMenu = globalThis.__codexLinuxAcpSlashMenu && typeof globalThis.__codexLinuxAcpSlashMenu.attach === "function"
      ? globalThis.__codexLinuxAcpSlashMenu.attach({
          textarea: msg,
          context: function () {
            return {
              conversationId: taskKey,
              childId: childId !== null ? childId : null,
              agentKind: childId !== null && loadedChild && loadedChild.childId === childId
                ? loadedChild.agentKind : null,
            };
          },
        })
      : null;

    var group = makeEl("fieldset", null, null);
    group.style.margin = "0 0 1rem";
    group.style.padding = "0.7rem 0.85rem";
    group.style.border = "1px solid color-mix(in srgb,CanvasText 22%,transparent)";
    group.style.borderRadius = "8px";
    group.appendChild(makeEl("legend", null, "Run target"));
    function targetRadio(value, title, desc) {
      var wrap = makeEl("label", null, null);
      wrap.style.display = "block";
      wrap.style.margin = "0.25rem 0";
      var input = makeEl(
        "input",
        { type: "radio", name: "codex-acp-target-" + seq, value: value },
        null
      );
      wrap.appendChild(input);
      wrap.appendChild(document.createTextNode(" " + title));
      var small = makeEl("small", null, desc);
      small.style.display = "block";
      small.style.marginLeft = "1.4rem";
      wrap.appendChild(small);
      return { wrap: wrap, input: input };
    }
    var readOnly = targetRadio(
      "read-only",
      "Investigate (read-only)",
      "The agent can inspect and report, without writing project files."
    );
    readOnly.input.checked = true;
    var iso = targetRadio(
      "isolated-worktree",
      "Isolated worktree (recommended)",
      "Runs in a separate copy. Current files stay untouched."
    );
    var cur = targetRadio(
      "current-branch",
      "Current branch",
      "Works directly in this checkout."
    );
    group.appendChild(readOnly.wrap);
    group.appendChild(iso.wrap);
    group.appendChild(cur.wrap);
    dlg.appendChild(group);

    function syncTargetOptions() {
      if (childId !== null) return;
      var selected = null;
      for (var i = 0; i < info.agents.length; i++) {
        if (info.agents[i].kind === agentSelect.value) {
          selected = info.agents[i];
          break;
        }
      }
      var caps = selected && selected.capabilities ? selected.capabilities : {};
      readOnly.input.disabled = caps.readOnly !== true;
      iso.input.disabled = caps.isolatedWorktree !== true;
      cur.input.disabled = caps.currentBranch !== true;
      if (readOnly.input.checked && readOnly.input.disabled) readOnly.input.checked = false;
      if (iso.input.checked && iso.input.disabled) iso.input.checked = false;
      if (cur.input.checked && cur.input.disabled) cur.input.checked = false;
      if (!readOnly.input.checked && !iso.input.checked && !cur.input.checked) {
        if (!readOnly.input.disabled) readOnly.input.checked = true;
        else if (!iso.input.disabled) iso.input.checked = true;
        else if (!cur.input.disabled) cur.input.checked = true;
      }
    }

    var sourceCheckoutWrap = makeEl("div", null, null);
    sourceCheckoutWrap.hidden = true;
    sourceCheckoutWrap.style.margin = "0 0 0.75rem";
    sourceCheckoutWrap.appendChild(makeEl("label", { for: id("source-checkout") }, "Source checkout"));
    var sourceCheckout = makeEl("input", {
      id: id("source-checkout"), type: "text", required: "",
      "aria-label": "Source checkout",
      placeholder: "/absolute/path/to/clean/checkout",
    }, null);
    sourceCheckout.style.display = "block";
    sourceCheckout.style.width = "100%";
    sourceCheckout.style.marginTop = "0.3rem";
    sourceCheckoutWrap.appendChild(sourceCheckout);
    dlg.appendChild(sourceCheckoutWrap);

    var warnBox = makeEl("div", null, null);
    warnBox.style.display = "none";
    warnBox.style.margin = "0 0 0.75rem";
    var warn = makeEl(
      "p",
      null,
      "Current-branch mode works directly in this checkout and can change " +
        "its files. Use it only when that is what you intend."
    );
    warn.style.fontWeight = "bold";
    warnBox.appendChild(warn);
    var ackLabel = makeEl("label", null, null);
    var ack = makeEl("input", { type: "checkbox", id: id("ack") }, null);
    ackLabel.appendChild(ack);
    ackLabel.appendChild(
      document.createTextNode(
        " I understand this works directly in the current branch."
      )
    );
    warnBox.appendChild(ackLabel);
    dlg.appendChild(warnBox);

    var sendReason = makeEl("p", { "aria-live": "polite" }, null);
    sendReason.style.fontSize = "0.85rem";
    sendReason.style.minHeight = "1.2em";
    sendReason.style.margin = "0.35rem 0";
    dlg.appendChild(sendReason);

    var row = makeEl("div", null, null);
    var sendBtn = makeEl("button", { type: "button", "data-acp-primary": "", "aria-describedby": id("send-reason") }, "Submit child task");
    sendReason.id = id("send-reason");
    row.appendChild(sendBtn);
    var turnActions = makeEl("div", { "data-acp-actions": "" }, null);
    turnActions.hidden = true;
    var steerBtn = makeEl("button", { type: "button", title: "Deliver this draft into the selected running turn" }, "Steer running turn");
    steerBtn.hidden = true;
    turnActions.appendChild(steerBtn);
    var interruptBtn = makeEl("button", { type: "button", title: "Stop the current turn and keep the session and draft" }, "Interrupt turn");
    interruptBtn.hidden = true;
    turnActions.appendChild(interruptBtn);
    row.appendChild(turnActions);
    dlg.appendChild(row);

    var outcome = makeEl("p", { "aria-live": "polite" }, null);
    dlg.appendChild(outcome);
    function showSendOutcome(message, failed) {
      outcome.setAttribute("data-acp-severity", failed ? "error" : "neutral");
      setText(outcome, message);
    }

    // A "queued" notice is a receipt from admission time. Later stored call
    // activity for the same message replaces it; any other notice shown since
    // then is left alone.
    var queuedSend = null;
    function settleQueuedOutcome(detail, followUps) {
      if (!queuedSend || queuedSend.childId !== detail.childId || outcome.textContent !== queuedSend.text) return;
      var latest = (detail.activity || []).filter(function (entry) {
        return entry.messageId === queuedSend.messageId;
      }).pop();
      var stage = latest && latest.stage;
      // A prompt that never reached the transport can end without a call
      // stage. Its queue row then holds the only recorded outcome.
      var row = (followUps && Array.isArray(followUps.recent) ? followUps.recent : []).find(function (entry) {
        return entry && entry.messageId === queuedSend.messageId;
      });
      if (row && !/^(local-write-|failed-|complete$|response-observed$)/.test(stage || "")) {
        var rowState = row.state, delivery = row.delivery;
        latest = {};
        if (rowState === "interrupted-not-dispatched" || rowState === "failed" && delivery === "not-dispatched") {
          stage = "failed-unconfirmed";
          latest = { prelaunchInterrupted: true };
        } else if (rowState === "interrupted-uncertain" || rowState === "failed")
          stage = delivery === "response-observed" ? "failed-after-response" : "failed-unconfirmed";
        else if (rowState === "delivered" || rowState === "sent" && delivery === "local-write-complete")
          stage = delivery === "response-observed" || delivery === "complete" ? "complete" : "local-write-complete";
      }
      if (stage === "local-write-complete")
        showSendOutcome("Follow-up delivered to local transport for child task: " + detail.childId +
          "; provider receipt unconfirmed", false);
      else if (stage === "response-observed" || stage === "complete")
        showSendOutcome("Agent response observed for the follow-up to child task: " + detail.childId, false);
      else if (stage === "failed-after-response")
        showSendOutcome("Agent response observed for the follow-up to child task: " + detail.childId +
          "; a later operation failed. Read the response before retrying", true);
      else if (stage === "failed-unconfirmed" && latest.prelaunchInterrupted === true)
        showSendOutcome("Follow-up was interrupted before dispatch and not sent to child task: " + detail.childId, true);
      else if (stage === "local-write-unconfirmed" || stage === "failed-unconfirmed")
        showSendOutcome("Follow-up delivery uncertain for child task: " + detail.childId + "; check activity before retrying", true);
      else return;
      queuedSend = null;
    }

    var history = makeEl("details", null, null);
    var historyHeading = makeEl("summary", null, "Council · This turn");
    history.appendChild(historyHeading);
    dlg.appendChild(history);

    var listStatus = makeEl("p", { "aria-live": "polite" }, null);
    listStatus.style.fontSize = "0.85rem";
    history.appendChild(listStatus);

    var councilHint = makeEl("p", null,
      "Recorded assignments, not the next-send roster. Main-agent fallback is not reported by this host.");
    councilHint.style.cssText = "font-size:.82rem;line-height:1.5;opacity:.8";
    history.appendChild(councilHint);
    var activityLink = makeEl("button", { type: "button" }, "View all ACP activity");
    activityLink.addEventListener("click", function () { revealActivity(null); });
    history.appendChild(activityLink);

    var childCards = makeEl("div", null, null);
    childCards.style.display = "grid";
    childCards.style.gap = "8px";
    history.appendChild(childCards);

    var taskCost = makeEl("p", null, null);
    taskCost.style.fontSize = "0.78rem";
    history.appendChild(taskCost);
    var agentCosts = makeEl("div", { "aria-label": "ACP cost by agent" }, null);
    agentCosts.style.fontSize = "0.78rem";
    history.appendChild(agentCosts);

    var childSelect = makeEl("select", { id: id("child"),
      "aria-label": "Existing child conversations" }, null);
    childSelect.style.margin = "0.25rem 0 0.5rem";
    childSelect.disabled = true;
    childSelect.hidden = true;
    history.appendChild(childSelect);

    var listRow = makeEl("div", { "data-acp-actions": "" }, null);
    var refreshListBtn = makeEl("button", { type: "button" }, "Refresh council");
    var loadBtn = makeEl("button", { type: "button" }, "Load conversation");
    loadBtn.disabled = true;
    loadBtn.hidden = true;
    listRow.appendChild(refreshListBtn);
    listRow.appendChild(loadBtn);
    history.appendChild(listRow);

    var detailMeta = makeEl("p", null, null);
    detailMeta.style.fontSize = "0.85rem";
    history.appendChild(detailMeta);

    var detailError = makeEl("p", { "aria-live": "polite" }, null);
    detailError.style.fontSize = "0.85rem";
    history.appendChild(detailError);

    var convoList = makeEl("ul", null, null);
    convoList.style.paddingLeft = "1.1rem";
    convoList.style.fontSize = "0.85rem";
    history.appendChild(convoList);

    var cancelBtn = makeEl("button", { type: "button", title: "Stop the child task, close its live session, and retire queued follow-ups" }, "Cancel child task");
    cancelBtn.disabled = true;
    cancelBtn.hidden = true;
    history.appendChild(cancelBtn);

    var cancelStatus = makeEl("p", { "aria-live": "polite" }, null);
    cancelStatus.style.fontSize = "0.85rem";
    history.appendChild(cancelStatus);
    function showPanelStatus(node, message, severity) {
      node.setAttribute("data-acp-severity", severity || "neutral");
      setText(node, message);
    }

    // Durable conversation loaded via host read(). Set only on a validated
    // read so a failed load never starts or implies a session. Follow-up
    // sends fall back to its binding while carrying the same childId.
    var loadedChild = null;
    var shownMessages = [];
    var messagePage = 0;
    var invalidMessageCount = 0;
    var listing = false;
    var reading = false;
    var readingChildId = null;
    var cancelling = false;
    var interrupting = false;
    var cancellingChildId = null;
    var autoLoadSoleRunning = true;
    var lastListResult = null;
    var closed = false;
    var listSequence = 0;
    var panelTimer = null;
    var reloadQueued = false;
    var displayedTurn = null;
    function panelTurn() {
      var lifecycle = globalThis.__codexLinuxAcpTurnLifecycle;
      var entry = lifecycle instanceof Map ? lifecycle.get(taskKey) : null;
      var submitted = globalThis.__codexLinuxAcpLatestComposerTurn;
      var submittedId = submitted instanceof Map ? submitted.get(taskKey) : null;
      // Only confirmed submission events set this map. A draft is not a turn.
      return entry && optId(entry.turnId) &&
        (!submittedId || submittedId === entry.submittedAtObservation || submittedId === entry.turnId)
        ? entry.turnId : optId(submittedId) || null;
    }
    function councilBusy() {
      var lifecycle = globalThis.__codexLinuxAcpTurnLifecycle;
      var live = lifecycle instanceof Map ? lifecycle.get(taskKey) : null;
      if (live && live.turnId === panelTurn() && live.active === true) return true;
      return !!(lastListResult && Array.isArray(lastListResult.children) && lastListResult.children.some(function (entry) {
        var item = validChildSummary(entry, String(conversationId));
        if (!item || (item.status !== "starting" && item.status !== "running")) return false;
        var progress = item.progress;
        // A finished tool call is a sub-step, not a finished prompt. Only
        // session-level terminal progress overrides a working assignment.
        if (progress && progress.kind === "status" &&
            ["idle", "completed", "failed", "cancelled"].includes(progress.status)) return false;
        var assignments = item.council ? item.council.assignments.filter(function (row) { return row.current !== false; }) : [];
        if (assignments.some(function (row) { return row.state === "starting" || row.state === "working"; })) return true;
        if (assignments.some(function (row) { return row.state === "reply-ready" || row.state === "unavailable"; })) return false;
        return item.status === "starting" || !!(progress && ["pending", "in_progress"].includes(progress.status));
      }));
    }
    function stopPoll() {
      if (panelTimer !== null) clearTimeout(panelTimer);
      panelTimer = null;
    }
    function schedulePoll() {
      stopPoll();
      if (isCurrent() && document.visibilityState !== "hidden" && councilBusy()) {
        panelTimer = setTimeout(function () { panelTimer = null; loadList(); }, 3000);
      }
    }
    function finishRefresh() {
      if (reloadQueued) { reloadQueued = false; loadList(); }
      else schedulePoll();
    }
    function onVisibilityChange() {
      if (!isCurrent()) return;
      if (document.visibilityState === "hidden") stopPoll();
      else loadList();
    }
    function revealActivity(target) {
      var detail = { taskId: taskKey, childId: target, handled: false };
      document.dispatchEvent(new CustomEvent("codex-acp-reveal-child", { detail: detail }));
      if (!detail.handled) setText(listStatus, "ACP activity is not mounted in this view. Open the task conversation to inspect sessions.");
    }
    function onCouncilChange(event) {
      if (!isCurrent() || !event.detail || event.detail.taskId !== taskKey) return;
      syncPicker();
      syncAgentOptions();
      refresh();
      if (displayedTurn !== panelTurn()) {
        ++listSequence; listing = false; reloadQueued = false;
        displayedTurn = panelTurn();
        childCards.replaceChildren();
      }
      loadList();
    }
    function onInventoryChange() {
      if (!isCurrent()) return;
      syncPicker();
      syncAgentOptions();
      refresh();
    }

    function isCurrent() {
      return !closed && activePanel !== null &&
        activePanel.dialog === dlg && dlg.isConnected;
    }

    function lockIdentity() {
      syncAgentOptions();
      readOnly.input.disabled = true;
      iso.input.disabled = true;
      cur.input.disabled = true;
      sourceCheckout.disabled = true;
      ack.disabled = !cur.input.checked;
      ack.checked = false;
    }

    function releaseChildBinding(removed) {
      var hadChild = childId !== null;
      childId = null;
      loadedChild = null;
      slashMenu?.sync?.();
      autoLoadSoleRunning = false;
      readOnly.input.disabled = false;
      iso.input.disabled = false;
      cur.input.disabled = false;
      sourceCheckout.disabled = false;
      ack.disabled = !cur.input.checked;
      if (removed) {
        readOnly.input.checked = true;
        iso.input.checked = false;
        cur.input.checked = false;
        sourceCheckout.value = "";
        ack.checked = false;
        ack.disabled = true;
        if (hadChild) showSendOutcome("Agent removed from the council. Choose an agent for a new message. The previous child remains available in ACP activity.", false);
      }
    }

    function startNewChildDraft(agentKind) {
      if (childId === null || !loadedChild || agentKind === loadedChild.agentKind) return;
      releaseChildBinding(false);
      showSendOutcome("New child draft for " + agentKind + ". The previous child remains open and is available in ACP activity.", false);
      syncAgentOptions();
      loadList();
    }

    function onAgentChange() {
      requireAgentChoice = !agentSelect.value;
      startNewChildDraft(agentSelect.value || null);
      syncModelOptions();
      refresh();
    }

    // The host's current grant for this task, when it can be read. A new
    // child whose agent, model and effort match exactly one granted tuple can
    // start from that grant: the host derives the run target, process access
    // and workspace there, so the panel does not ask the owner to repeat them.
    var grantedAgents = null, grantedAgentsAt = 0, grantedAgentsPending = false;
    function loadGrantedAgents(force) {
      var bridge = readBridge();
      if (!taskKey || !bridge || typeof bridge.getGrantStatus !== "function") {
        grantedAgents = null;
        return;
      }
      if (grantedAgentsPending || (!force && grantedAgentsAt && Date.now() - grantedAgentsAt < 15000)) return;
      grantedAgentsPending = true;
      Promise.resolve().then(function () { return bridge.getGrantStatus({ conversationId: taskKey }); })
        .then(function (value) {
          if (!isCurrent()) return;
          grantedAgents = value && !value.error && value.state === "active" && Array.isArray(value.agents)
            ? value.agents.filter(function (agent) {
              return agent && typeof agent.kind === "string" &&
                typeof agent.modelId === "string" && typeof agent.effortId === "string" &&
                ["read-only", "isolated-worktree", "current-branch"].includes(agent.targetMode);
            }) : [];
          grantedAgentsAt = Date.now();
        })
        .catch(function () {
          if (!isCurrent()) return;
          grantedAgents = [];
          grantedAgentsAt = Date.now();
        })
        .then(function () {
          grantedAgentsPending = false;
          if (isCurrent()) refresh();
        });
    }
    function grantedStartFor(sel) {
      if (childId !== null || !sel || !sel.agentKind || !sel.agentConfig ||
          !Array.isArray(grantedAgents)) return null;
      var matches = grantedAgents.filter(function (agent) {
        return agent.kind === sel.agentKind && agent.modelId === sel.agentConfig.modelId &&
          agent.effortId === sel.agentConfig.effortId;
      });
      return matches.length === 1 ? matches[0] : null;
    }
    // Keep the visible target selection aligned with the grant that will
    // start the child. The host derives the target and access from the grant,
    // so a read-only-looking panel must never hide a writable start.
    function syncGrantedTarget(granted) {
      if (!granted || childId !== null) return;
      var mode = granted.targetMode;
      if (mode !== "read-only" && mode !== "isolated-worktree" && mode !== "current-branch") return;
      readOnly.input.checked = mode === "read-only";
      iso.input.checked = mode === "isolated-worktree";
      cur.input.checked = mode === "current-branch";
      if (mode !== "current-branch") ack.checked = false;
    }
    function grantedFollowUpConfirmsCheckout(sel) {
      // A current-checkout follow-up needs the owner's explicit selection. The
      // host accepts the current grant's recorded selection for the same tuple
      // instead of another confirmation; mirror that so the panel does not
      // block a grant-confirmed continuation.
      if (childId === null || !loadedChild || !Array.isArray(grantedAgents)) return false;
      var childAccess = loadedChild.accessMode === "trusted-full-host" ? "trusted-full-host" : "ordinary";
      return grantedAgents.some(function (agent) {
        return agent.kind === loadedChild.agentKind && agent.modelId === loadedChild.modelId &&
          agent.effortId === loadedChild.effortId && agent.targetMode === "current-branch" &&
          (agent.accessMode === undefined || agent.accessMode === childAccess) &&
          grantedCheckoutMatches(agent, loadedChild.target);
      });
    }
    // The current grant confirms this checkout only when it names the same one.
    // When either snapshot omits a path, the tuple match alone is the older
    // evidence the host also accepted; a different named path is never a match.
    function grantedCheckoutMatches(agent, checkoutPath) {
      if (typeof agent.projectRoot !== "string" || typeof checkoutPath !== "string") return true;
      return agent.projectRoot === checkoutPath;
    }
    function grantedStartText(granted) {
      return granted.targetMode +
        (granted.accessMode === "trusted-full-host" ? " · trusted full host" : " · ordinary access") +
        (granted.workspace && typeof granted.workspace.path === "string"
          ? " · workspace " + granted.workspace.path : "");
    }

    // Host workflow readiness prepared for the selected grant across start,
    // send, and resume workflows. Prepared in the background so one-click
    // actions are never gated or delayed, preserving truthful host confidence.
    var preparedReadiness = {
      start: null,
      send: null,
      resume: null,
    };
    var readinessKey = "";
    var readinessPending = false;
    var readinessGeneration = 0;

    // Host-observed adapter identity for readiness cache validation: the runtime
    // revision and eligibility the host reports for this agent. A change in either
    // invalidates a verdict computed for the older runtime. The factory is
    // serialized into the renderer, so the helper lives inside it.
    function observedAdapterKey(host, kind) {
      var agents = host && Array.isArray(host.agents) ? host.agents : [];
      var agent = kind ? agents.find(function (item) { return item && item.kind === kind; }) : null;
      if (!agent) return "no-agent";
      return [agent.runtimeRevision || "", agent.eligible === false ? "ineligible" : "eligible"].join("/");
    }
    function prepareGrantReadiness(granted, sel, force) {
      var bridge = readBridge();
      if (!taskKey || !bridge || typeof bridge.inspectWorkflowReadiness !== "function") return;
      var agentKind = (granted && granted.kind) || (sel && sel.agentKind) || null;
      var modelId = (granted && granted.modelId) || (sel && sel.agentConfig && sel.agentConfig.modelId) || null;
      var effortId = (granted && granted.effortId) || (sel && sel.agentConfig && sel.agentConfig.effortId) || null;

      var grantedAccessMode = (granted && granted.accessMode) || null;
      var grantedTargetMode = (granted && granted.targetMode) || null;
      var grantedWorkspace = (granted && granted.workspace && granted.workspace.path) || null;
      var selectedTargetMode = (sel && sel.targetMode) || null;
      var selectedAck = (sel && Boolean(sel.ack)) || false;
      var selectedProjectRoot = (sel && sel.projectRoot) || null;
      var selectedSourceCheckout = (sel && sel.sourceCheckout) || null;
      var currentChild = childId || null;

      if (!agentKind) {
        if (readinessKey !== "") {
          readinessKey = "";
          readinessGeneration++;
          readinessPending = false;
          preparedReadiness.start = null;
          preparedReadiness.send = null;
          preparedReadiness.resume = null;
          if (activePanel) activePanel.workflowReadiness = preparedReadiness;
          sendReason.removeAttribute("data-acp-readiness");
          dlg.removeAttribute("data-acp-readiness");
          sendReason.removeAttribute("title");
        }
        return;
      }

      var key = [
        taskKey || "",
        agentKind,
        modelId || "",
        effortId || "",
        grantedAccessMode || "",
        grantedTargetMode || "",
        grantedWorkspace || "",
        grantedAgentsAt || 0,
        selectedTargetMode || "",
        selectedAck ? "ack" : "noack",
        selectedProjectRoot || "",
        selectedSourceCheckout || "",
        currentChild || "",
        // Host-observed child state can change readiness for the same
        // selection (cancellation, delivery, cleanup, reconciliation,
        // runtime revision and route-pause observations).
        loadedChild && loadedChild.observationRevision || "",
        loadedChild && loadedChild.status || "",
        loadedChild && loadedChild.phase || "",
        loadedChild && loadedChild.phaseTerminalCause || "",
        loadedChild && loadedChild.runtimeRevision || "",
        loadedChild && loadedChild.catalogRevision || "",
        loadedChild && loadedChild.binding ? "bound" : "unbound",
        loadedChild && loadedChild.resumeUnavailable
          ? "resume-unavailable:" + (loadedChild.resumeUnavailableReason || "")
          : "resume-available",
        loadedChild && loadedChild.followUps && typeof loadedChild.followUps === "object"
          ? [loadedChild.followUps.state, loadedChild.followUps.queueLength,
              loadedChild.followUps.recent, loadedChild.followUps.draining].join(",")
          : "",
        storedStartAttemptKeys(taskKey).join(","),
        observedAdapterKey(bridge, agentKind),
      ].join(":");
      var expectedTargetMode = grantedTargetMode || selectedTargetMode || null;
      // WP2-10: the host returns the selection it evaluated. A verdict for a
      // different agent/model/effort/target must never be displayed for the
      // current selection; an older host without the fingerprint keeps the
      // existing generation/key guard.
      function readinessEvaluatedSelection(result) {
        var evaluated = result && result.evaluatedSelection;
        if (!evaluated || typeof evaluated !== "object") return true;
        return (evaluated.agentKind ?? null) === (agentKind ?? null) &&
          (evaluated.modelId ?? null) === (modelId ?? null) &&
          (evaluated.effortId ?? null) === (effortId ?? null) &&
          (expectedTargetMode === null ||
            (evaluated.targetMode ?? null) === expectedTargetMode);
      }

      if (!force && readinessKey === key) return;

      // Evidence changed: clear confidence immediately so stale confidence is not shown
      readinessGeneration++;
      preparedReadiness.start = null;
      preparedReadiness.send = null;
      preparedReadiness.resume = null;
      if (activePanel) activePanel.workflowReadiness = preparedReadiness;
      sendReason.removeAttribute("data-acp-readiness");
      dlg.removeAttribute("data-acp-readiness");
      sendReason.removeAttribute("title");

      readinessKey = key;
      readinessPending = true;
      var gen = readinessGeneration;

      var baseParams = {
        conversationId: taskKey,
        agentKind: agentKind,
        modelId: modelId,
        effortId: effortId,
        targetMode: selectedTargetMode || grantedTargetMode || null,
        accessMode: grantedAccessMode || null,
        projectRoot: selectedProjectRoot || null,
      };

      // START readiness reports only the explicit per-send checkbox. A grant never
      // supplies it, so an unchecked box is sent as false rather than omitted.
      Promise.all([
        bridge.inspectWorkflowReadiness(Object.assign({}, baseParams, { workflow: "start", acknowledgedDirectBranch: selectedAck === true,
          startAttemptKeys: storedStartAttemptKeys(taskKey) })),
        bridge.inspectWorkflowReadiness(Object.assign({}, baseParams, { workflow: "send", childId: currentChild })),
        bridge.inspectWorkflowReadiness(Object.assign({}, baseParams, { workflow: "resume", childId: currentChild, resumeChildId: currentChild })),
      ]).then(function (results) {
        if (!isCurrent() || gen !== readinessGeneration || readinessKey !== key) return;
        readinessPending = false;
        applyStartAttemptEvidence(taskKey, results[0]);
        preparedReadiness.start = results[0] && results[0].level && readinessEvaluatedSelection(results[0])
          ? results[0] : null;
        preparedReadiness.send = results[1] && results[1].level && readinessEvaluatedSelection(results[1])
          ? results[1] : null;
        preparedReadiness.resume = results[2] && results[2].level && readinessEvaluatedSelection(results[2])
          ? results[2] : null;
        if (activePanel) {
          activePanel.workflowReadiness = preparedReadiness;
        }
        refresh();
      }).catch(function () {
        if (!isCurrent() || gen !== readinessGeneration) return;
        readinessPending = false;
        readinessKey = "";
        preparedReadiness.start = null;
        preparedReadiness.send = null;
        preparedReadiness.resume = null;
        if (activePanel) {
          activePanel.workflowReadiness = preparedReadiness;
        }
        sendReason.removeAttribute("data-acp-readiness");
        dlg.removeAttribute("data-acp-readiness");
        sendReason.removeAttribute("title");
      });
    }

    // Durable start guard. An uncertain start without a child ID may already have created a
    // child, and nothing in the panel can prove otherwise, so Start for that conversation stays
    // held. The guard is persisted, so reopening or refreshing the panel cannot turn the
    // unresolved start into a new send. Only host evidence for the same attempt key releases it:
    // an explicit start sends no key, so its guard is never released. Unrelated activity is
    // never read here.
    var STARTED_HOLD_TEXT = "A previous start in this conversation may have created a child, and its outcome is unresolved. Check the activity list before starting again.";
    var START_GUARD_STORAGE_KEY = "codex-acp-start-guard-v1";
    var startGuardMemory = [];
    function startGuardStorage() {
      try { return globalThis.localStorage || null; } catch (err) { return null; }
    }
    function isStartGuardRecord(record) {
      return record !== null && typeof record === "object" && typeof record.taskId === "string" &&
        record.taskId !== "" && (record.attemptKey === null || typeof record.attemptKey === "string") &&
        typeof record.recordedAt === "number";
    }
    // The persisted records, or null when the stored value cannot be read. Null is unknown state.
    function readStoredStartGuards() {
      var store = startGuardStorage();
      if (store === null) return null;
      var raw;
      try { raw = store.getItem(START_GUARD_STORAGE_KEY); } catch (err) { return null; }
      if (raw === null || raw === undefined) return [];
      try {
        var parsed = JSON.parse(raw);
        if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.records) ||
            !parsed.records.every(isStartGuardRecord)) return null;
        return parsed.records;
      } catch (err) { return null; }
    }
    function writeStoredStartGuards(records) {
      var store = startGuardStorage();
      if (store === null) return false;
      try {
        store.setItem(START_GUARD_STORAGE_KEY, JSON.stringify({ v: 1, records: records }));
        return true;
      } catch (err) { return false; }
    }
    // True when Start for this conversation must be held. An unreadable store is unknown state,
    // so every conversation holds rather than guessing which one is safe.
    function startGuardFor(taskId) {
      var stored = readStoredStartGuards();
      if (stored === null) return true;
      return stored.concat(startGuardMemory).some(function (record) { return record.taskId === taskId; });
    }
    function holdStartAttempt(taskId, attemptKey) {
      if (typeof taskId !== "string" || taskId === "" || typeof attemptKey !== "string" || attemptKey === "") return false;
      var record = { taskId: taskId, attemptKey: attemptKey, recordedAt: Date.now() };
      var stored = readStoredStartGuards();
      return stored !== null && writeStoredStartGuards(stored.concat([record]));
    }
    function storedStartAttemptKeys(taskId) {
      var stored = readStoredStartGuards();
      if (stored === null) return [];
      return stored.filter(function (record) { return record.taskId === taskId && typeof record.attemptKey === "string"; })
        .map(function (record) { return record.attemptKey; }).slice(0, 64);
    }
    // Releases only the guard whose own attempt key the host has settled or not dispatched.
    function releaseStartAttempt(taskId, attemptKey) {
      if (typeof attemptKey !== "string" || attemptKey === "") return;
      var keep = function (record) { return !(record.taskId === taskId && record.attemptKey === attemptKey); };
      startGuardMemory = startGuardMemory.filter(keep);
      var stored = readStoredStartGuards();
      if (stored !== null) writeStoredStartGuards(stored.filter(keep));
    }
    // Only an exact host receipt for a guarded attempt can identify its child.
    function applyStartAttemptEvidence(taskId, readiness) {
      var entries = readiness && Array.isArray(readiness.startAttempts) ? readiness.startAttempts : [];
      var keys = storedStartAttemptKeys(taskId);
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (!entry || entry.state !== "settled" || keys.indexOf(entry.attemptKey) < 0 ||
            typeof entry.childId !== "string" || entry.childId === "" ||
            (childId !== null && childId !== entry.childId)) continue;
        childId = entry.childId;
        slashMenu?.sync?.();
        lockIdentity();
        releaseStartAttempt(taskId, entry.attemptKey);
        readExactChild(childId, false, true);
      }
    }
    // Send gate shared by refresh() and doSend(): once this panel is bound
    // to a host-minted child (created or loaded), only a follow-up message
    // is required; the childId path reuses the existing send contract.
    function sendBlocked(sel) {
      info = admittedAgents();
      if (interrupting || currentTurnControls()?.interrupting) return "Waiting for the current turn to settle…";
      if (cancelling) return "Cancelling child task…";
      if (pending) return "Sending…";
      // A follow-up whose delivery was uncertain must not be replayed: the
      // duplicate would create a second provider turn. Send stays blocked
      // until a fresh child read settles that message's delivery.
      if (childId !== null && pendingUncertainDraft)
        return "The previous message may have been sent. Load the child conversation and check its delivery before sending again.";
      // An uncertain start without a child ID may already have created a child.
      if (childId === null && taskKey && readStoredStartGuards() === null)
        return "Start is unavailable because previous start attempts cannot be checked in local storage.";
      if (childId === null && taskKey && startGuardFor(taskKey)) return STARTED_HOLD_TEXT;
      if (!taskKey) return "Start or open a task before sending a direct ACP message.";
      if (!info.hasBridge || !info.hasSend)
        return describeSendBlock(info, sel);
      if (!sel.councilSelected) return "Choose an agent selected in the ACP council to send a message.";
      if (childId === null && grantedStartFor(sel) !== null) {
        // The host derives the target, access and workspace from the grant;
        // only the agent choice and the prepared message remain the owner's.
        if (!info.agents.some(function (entry) { return entry.kind === sel.agentKind; }))
          return "This agent is no longer eligible to receive messages.";
        if (!sel.agentConfig) return "Select this agent, its model, and reasoning effort in the ACP access picker above before sending.";
        if (!sel.message) return "Write a message to the agent first.";
        return "";
      }
      if (childId !== null) {
        if (!loadedChild || loadedChild.childId !== childId || loadedChild.status !== "running")
          return "This child has no verified live ACP connection. Load its status and cause; if the session ended or needs reconciliation, start a new child in this same Codex task.";
        var boundKind = (loadedChild && loadedChild.agentKind) || sel.agentKind;
        if (boundKind === "pi" && info.unavailable) return describeSendBlock(info, sel);
        if (!info.agents.some(function (entry) { return entry.kind === boundKind; }))
          return "This child agent is no longer eligible to receive messages.";
        if (!sel.agentConfig) return "This child's exact model and runtime identity are unavailable.";
        if (!sel.message)
          return "Write a follow-up message to continue this child task.";
        var mode = sel.targetMode || (loadedChild && loadedChild.targetMode);
        if (mode === "current-branch" && !sel.ack && !grantedFollowUpConfirmsCheckout(sel))
          return "Confirm direct-branch mode to continue.";
        return "";
      }
      return describeSendBlock(info, sel);
    }

    function childOptionLabel(summary) {
      var extra = [];
      if (summary.agentKind) extra.push(displayAgentKind(summary.agentKind));
      if (summary.status) extra.push(summary.status);
      return extra.length > 0
        ? summary.childId + " (" + extra.join(", ") + ")"
        : summary.childId;
    }

    function refreshReadButtons() {
      var hasSelection = !childSelect.disabled && !!childSelect.value;
      var bridge = readBridge();
      loadBtn.disabled = reading || cancelling || !hasSelection ||
        !bridge || typeof bridge.read !== "function";
      var cancellable = loadedChild && childId === loadedChild.childId &&
        (loadedChild.status === "starting" || loadedChild.status === "running");
      cancelBtn.hidden = !cancellable;
      cancelBtn.disabled = !cancellable || cancelling || interrupting || reading ||
        !bridge || typeof bridge.cancel !== "function";
    }

    function setListEnabled(enabled) {
      childSelect.disabled = !enabled;
      loadBtn.disabled = reading || !enabled;
      refreshReadButtons();
    }

    function finishList(result, failed) {
      if (!isCurrent()) return;
      lastListResult = result;
      listing = false;
      listStatus.setAttribute("data-acp-severity", failed ? "error" : "neutral");
      opticsStatus.setAttribute("data-acp-severity", failed ? "error" : "neutral");
      childCards.replaceChildren();
      opticsCards.replaceChildren();
      var selectedChildId = childSelect.value || (loadedChild && loadedChild.childId) || "";
      childSelect.replaceChildren();
      var turnId = panelTurn();
      displayedTurn = turnId;
      var lifecycle = globalThis.__codexLinuxAcpTurnLifecycle;
      var live = lifecycle instanceof Map ? lifecycle.get(taskKey) : null;
      setText(historyHeading, "Council · This turn");
      var knownLifecycle = live && live.turnId === turnId && typeof live.active === "boolean";
      var lifecycleText = knownLifecycle ? live.active ? "Turn active" : "Turn finished"
        : "Turn lifecycle not reported by this view";
      var usable = result && Array.isArray(result.children);
      var valid = usable ? result.children.map(function (entry) {
        return validChildSummary(entry, String(conversationId));
      }).filter(Boolean) : [];
      childSelect.appendChild(makeEl("option", { value: "" }, "Choose a child conversation"));
      valid.forEach(function (item) {
        childSelect.appendChild(makeEl("option", { value: item.childId }, childOptionLabel(item)));
      });
      childSelect.value = valid.some(function (item) { return item.childId === selectedChildId; })
        ? selectedChildId : "";
      childSelect.hidden = valid.length === 0;
      loadBtn.hidden = valid.length === 0;
      var incomplete = !usable || valid.length !== result.children.length || valid.some(function (entry) { return !entry.council; });
      setText(listStatus, lifecycleText + (turnId ? " · " + turnId : " · No turn identity reported") +
        ". " + (councilBusy() ? "Auto-updating while a turn or ACP operation is active." :
          "Auto-update paused: no active turn or ACP operation reported. Use Refresh council to check again.") +
        " Last checked: " + new Date().toLocaleTimeString() +
        ". Bounded history: up to 64 assignments per session; older operation evidence may be unavailable." +
        (incomplete ? " Some assignment data is unavailable; this is not a complete roster." : ""));
      var roles = [["investigator", "Investigator"], ["planner", "Planner"], ["architect", "Architect"],
        ["workhorse", "Workhorse"], ["critic", "Critic"], ["code-reviewer", "Code reviewer"]];
      var palette = { agy: "#14b8a6", "claude-code": "#f97316", "codex-acp": "#22c55e", "grok-build": "#ec4899",
        opencode: "#a855f7", pi: "#06b6d4", cursor: "#eab308", muse: "#6366f1", mcode: "#f43f5e", "qwen-code": "#38bdf8", mimo: "#eab308" };
      function badge(label, value, color) {
        var el = makeEl("span", null, label + ": " + (value === "" ? "(empty)" : value || "Not reported"));
        el.style.cssText = "padding:2px 6px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);" +
          "border-radius:6px;overflow-wrap:anywhere;font-size:.82rem;color:color-mix(in srgb," + color + " 55%,CanvasText)";
        return el;
      }
      roles.forEach(function (role) {
        var section = makeEl("section", { "aria-label": role[1], "data-acp-council-role": role[0] }, null);
        section.style.cssText = "padding:9px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:8px";
        section.appendChild(makeEl("strong", null, role[1]));
        var count = 0;
        if (turnId) valid.forEach(function (item) {
          var matching = (item.council ? item.council.assignments : []).filter(function (assignment) {
            return assignment && assignment.role === role[0] && assignment.turnId === turnId &&
              optId(assignment.messageId) && optId(assignment.phaseId);
          });
          // A child can receive several prompts in one role. Show its latest
          // assignment once; distinct child IDs remain distinct parallel seats.
          var assignment = matching.find(function (row) { return row.current === true; }) || matching.at(-1);
          if (assignment) {
            count++;
            var states = { starting: "Starting", working: "Working", "reply-ready": "Reply ready", unavailable: "Unavailable" };
            var state = states[assignment.state] || "Unavailable";
            var activity = item.lastActivity;
            var currentObservation = activity && activity.messageId === assignment.messageId;
            var failedAssignment = state === "Unavailable" || (currentObservation &&
              (["failed", "reconciliation-required"].includes(item.status) ||
              (item.progress && item.progress.status === "failed")));
            var card = makeEl("div", { "data-acp-assignment": item.childId + ":" + role[0] }, null);
            card.setAttribute("data-acp-assignment-severity", failedAssignment ? "error" : "neutral");
            var displayKind = displayAgentKind(item.agentKind);
            card.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:center;border-left:3px solid " +
              (palette[displayKind] || "#94a3b8") + ";padding-left:7px";
            card.append(badge("Agent", displayKind, palette[displayKind] || "#94a3b8"),
              badge("Model", item.modelId, "#60a5fa"), badge("Effort", item.effortId, "#fbbf24"));
            var status = badge("State", state, state === "Unavailable" ? "#f87171" : state === "Reply ready" ? "#4ade80" : "#fbbf24");
            status.setAttribute("data-acp-severity", failedAssignment ? "error" : state === "Reply ready" ? "success" : "warning");
            status.style.color = failedAssignment ? "var(--acp-status-error)" :
              state === "Reply ready" ? "var(--acp-status-success)" : "var(--acp-status-warning)";
            status.title = typeof assignment.reason === "string" ? assignment.reason.slice(0, 256) : "";
            card.appendChild(status);
            var phase = makeEl("small", null, assignment.phaseId);
            phase.style.cssText = "width:100%;overflow-wrap:anywhere;opacity:.8";
            card.appendChild(phase);
            if (matching.length > 1) {
              var prompts = makeEl("small", null, matching.length + " prompts in this turn");
              prompts.style.cssText = "width:100%;opacity:.8";
              card.appendChild(prompts);
            }
            var observation = makeEl("small", null, currentObservation && item.progress
              ? "Observed: " + progressText(item.progress, item.status) : "No progress reported for this assignment");
            observation.style.cssText = "width:100%;overflow-wrap:anywhere";
            observation.setAttribute("data-acp-severity", failedAssignment ? "error" : "neutral");
            card.appendChild(observation);
            var lastActivity = makeEl("small", null, currentObservation
              ? "Last activity: " + callStage(activity.stage) + " · " + activity.at
              : "No activity reported for this assignment");
            lastActivity.setAttribute("data-acp-severity", failedAssignment ? "error" : "neutral");
            card.appendChild(lastActivity);
            var view = makeEl("button", { type: "button" }, "View conversation");
            view.addEventListener("click", function () { revealActivity(item.childId); });
            card.appendChild(view);
            section.appendChild(card);
          }
        });
        if (!count) section.appendChild(makeEl("p", null, !turnId || incomplete ? "Assignments not reported" : "Unassigned · no host-recorded dispatch"));
        childCards.appendChild(section);
      });
      setListEnabled(valid.length > 0);
      refresh();
      // A bound child's list summary can move (cancelled, reconciliation) while the
      // panel holds an older detail. Re-read once per new summary, so the readiness
      // key and verdict follow the host instead of keeping a stale HIGH.
      if (childId !== null && loadedChild && loadedChild.childId === childId) {
        var boundSummary = valid.find(function (item) { return item && item.childId === childId; });
        var boundKey = boundSummary ? [boundSummary.status || "", boundSummary.observationRevision || ""].join(":") : "";
        var loadedKey = [loadedChild.status || "", loadedChild.observationRevision || ""].join(":");
        if (boundKey !== "" && boundKey !== loadedKey && boundKey !== boundSummaryKey && !reading) {
          boundSummaryKey = boundKey;
          readExactChild(childId, false, true);
        }
      }
      var running = valid.filter(function (item) { return item.status === "running"; });
      if (autoLoadSoleRunning && info.hasRead && childId === null && running.length === 1 && !reading)
        readExactChild(running[0].childId, false);
      if (!failed) finishRefresh();
    }

    function failList(message) {
      if (!isCurrent()) return;
      listing = false;
      opticsCards.replaceChildren();
      finishList(null, true);
      setText(listStatus, message + " Use Refresh council to try again.");
      setText(opticsStatus, message);
      setListEnabled(false);
      childSelect.hidden = true;
      loadBtn.hidden = true;
      refresh();
      finishRefresh();
    }

    function loadList() {
      if (!isCurrent()) return;
      stopPoll();
      if (!taskKey) {
        opticsCards.replaceChildren();
        setText(listStatus, "Child tasks will appear after this task has an ID.");
        setText(opticsStatus, "ACP activity will appear after this task has an ID.");
        setListEnabled(false);
        return;
      }
      var bridge = readBridge();
      if (!bridge) {
        opticsCards.replaceChildren();
        listStatus.setAttribute("data-acp-severity", "error");
        opticsStatus.setAttribute("data-acp-severity", "error");
        setText(
          listStatus,
          "Council assignments are unavailable without a host bridge."
        );
        setText(opticsStatus, "ACP client calls unavailable without a host bridge.");
        setListEnabled(false);
        return;
      }
      if (typeof bridge.list !== "function") {
        opticsCards.replaceChildren();
        listStatus.setAttribute("data-acp-severity", "error");
        opticsStatus.setAttribute("data-acp-severity", "error");
        setText(
          listStatus,
          "Council assignments are unavailable: the host bridge provides no list method."
        );
        setText(opticsStatus, "ACP client calls unavailable: the host bridge provides no list method.");
        setListEnabled(false);
        return;
      }
      if (listing) { reloadQueued = true; return; }
      listing = true;
      var requestSequence = ++listSequence;
      var requestTurn = panelTurn();
      function stillCurrent() { return isCurrent() && requestSequence === listSequence && requestTurn === panelTurn(); }
      function acceptList(value) { if (stillCurrent()) finishList(value); }
      refresh();
      listStatus.setAttribute("data-acp-severity", "neutral");
      opticsStatus.setAttribute("data-acp-severity", "neutral");
      setText(listStatus, "Refreshing council assignments…");
      setText(opticsStatus, "Loading ACP client call snapshots…");
      var payload = {
        conversationId:
          conversationId === null || typeof conversationId === "undefined"
            ? null
            : conversationId,
      };
      try {
        var ret = bridge.list(payload);
        if (
          ret !== null &&
          typeof ret === "object" &&
          typeof ret.then === "function"
        ) {
          ret.then(acceptList, function (err) {
            if (!stillCurrent()) return;
            failList(
              "Could not load council assignments: " +
                (err && err.message ? String(err.message) : "unknown error")
            );
          });
        } else {
          acceptList(ret);
        }
      } catch (err) {
        failList(
          "Could not load council assignments: " +
            (err && err.message ? String(err.message) : "unknown error")
        );
      }
    }

    function clearConversation() {
      while (convoList.firstChild) convoList.removeChild(convoList.firstChild);
      opticsTimeline.replaceChildren();
      opticsMessages.replaceChildren();
      shownMessages = [];
      messagePage = 0;
      invalidMessageCount = 0;
      setText(opticsMessageStatus, "");
      olderMessagesBtn.disabled = true;
      newerMessagesBtn.disabled = true;
      opticsDetail.hidden = true;
      setText(opticsDetailMeta, "");
      setText(detailMeta, "");
    }

    function renderStoredMessages() {
      opticsMessages.replaceChildren();
      var total = shownMessages.length;
      var end = Math.max(0, total - messagePage * 20);
      var start = Math.max(0, end - 20);
      olderMessagesBtn.disabled = start === 0;
      newerMessagesBtn.disabled = messagePage === 0;
      if (total === 0) {
        setText(opticsMessageStatus, "No valid stored child messages." +
          (invalidMessageCount ? " " + invalidMessageCount + " malformed entries omitted." : ""));
        return;
      }
      setText(opticsMessageStatus, "Showing stored messages " + (start + 1) + "–" + end +
        " of " + total + ". Use Older/Newer messages to view the rest; this is a read snapshot." +
        (invalidMessageCount ? " " + invalidMessageCount + " malformed entries omitted." : ""));
      for (var i = start; i < end; i++) {
        var entry = shownMessages[i];
        var stored = makeEl("li", null, null);
        stored.style.cssText = "list-style:none;margin:0 0 10px;padding:10px 12px;border-radius:8px;" +
          "border-left:3px solid " + (entry.actor === "agent" ?
            "color-mix(in srgb,#8b5cf6 68%,CanvasText)" : "Highlight") + ";" +
          "background:color-mix(in srgb," + (entry.actor === "agent" ? "#8b5cf6 10%" : "Highlight 8%") +
          ",Canvas);overflow-wrap:anywhere;line-height:1.5";
        var storedHead = actorName(entry.actor) + " · " + entry.messageId;
        if (entry.createdAt !== null) storedHead += " · " + String(entry.createdAt);
        if (entry.actor !== "agent") storedHead += " · stored prompt, not delivery proof";
        var storedLabel = makeEl("strong", null, storedHead);
        storedLabel.style.cssText = "display:block;margin-bottom:6px;font-size:.82rem;color:" +
          (entry.actor === "agent" ? "color-mix(in srgb,#8b5cf6 68%,CanvasText)" : "Highlight");
        stored.appendChild(storedLabel);
        var storedBody = makeEl("div", null, null);
        var markdown = readMarkdown();
        if (markdown) {
          storedBody.style.cssText = "font:inherit;line-height:1.5";
          markdown.render(storedBody, entry.text);
        } else {
          storedBody.style.cssText = "font:inherit;line-height:1.5;white-space:pre-wrap";
          setText(storedBody, entry.text);
        }
        stored.appendChild(storedBody);
        var copyRow = makeEl("div", null, null);
        copyRow.style.cssText = "margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap";
        var copyButton = makeEl("button", { type: "button" }, "Copy original");
        copyButton.setAttribute("aria-label", "Copy original text of message " + entry.messageId);
        var copyStatus = makeEl("span", { "aria-live": "polite" }, null);
        copyStatus.style.fontSize = "0.82rem";
        (function (original) {
          copyButton.addEventListener("click", function () { copyOriginalText(original, copyStatus); });
        })(entry.text);
        copyRow.appendChild(copyButton);
        copyRow.appendChild(copyStatus);
        stored.appendChild(copyRow);
        opticsMessages.appendChild(stored);
      }
    }

    function renderDetail(detail) {
      clearConversation();
      var count = 0;
      function meta(label, value, tone, color) {
        if (count++) detailMeta.appendChild(makeEl("span", null, " · "));
        var part = makeEl("span", { "data-acp-detail-field": label }, null);
        part.appendChild(makeEl("span", { "data-acp-detail-label": "" }, label + ": "));
        var valueNode = makeEl("span", { "data-acp-detail-tone": tone || "neutral" }, value);
        // A metric accent overrides the tone colour. The token rows carry one
        // accent per metric so the numbers stay separable.
        if (color) valueNode.style.color = color;
        part.appendChild(valueNode);
        detailMeta.appendChild(part);
      }
      var failure = ["failed", "reconciliation-required"].includes(detail.status) ||
        (detail.progress && (detail.progress.status === "failed" || /^Agent turn failed/.test(detail.progress.title || "")));
      var statusTone = failure ? "error" : detail.status === "succeeded" ? "green" : "blue";
      if (detail.status) meta("Status", childStatusText(detail), statusTone);
      if (detail.agentKind) meta("Agent", displayAgentKind(detail.agentKind), "blue");
      if (detail.targetMode) meta("Target", detail.targetMode, detail.targetMode === "current-branch" ? "warning" : "green");
      if (detail.accessMode === "trusted-full-host")
        meta("Access", "Trusted full host (ordinary Ubuntu account)", "warning");
      if (detail.target) meta("Path", detail.target, "teal");
      if (detail.branch) meta("Branch", detail.branch, "teal");
      meta("Requested model/effort", detail.modelId && detail.effortId ? detail.modelId + " / " + detail.effortId : "not reported", detail.modelId && detail.effortId ? "purple" : "neutral");
      meta("Observed model/effort", detail.observedModelId && detail.observedEffortId ? detail.observedModelId + " / " + detail.observedEffortId : "not reported", detail.observedModelId && detail.observedEffortId ? "purple" : "neutral");
      var costText = displayDetailCost(detail);
      meta("Cost", costText, costText === "not reported" ? "neutral" : "teal");
      if (detail.usageObservedAt) meta("Cost observed", detail.usageObservedAt, "neutral");
      var detailUsage = currentUsage(detail);
      var tokenRows = tokenUsageRows(detailUsage.tokens);
      if (tokenRows.length) {
        for (var tokenIndex = 0; tokenIndex < tokenRows.length; tokenIndex++) {
          // The metric rows carry their own accent. The agent-reported pair
          // has no metric accent and stays in the neutral tone, because it is
          // a different evidence tier rather than a measured breakdown.
          meta(tokenRows[tokenIndex].label, tokenRows[tokenIndex].value, "neutral",
            tokenRows[tokenIndex].color);
        }
        if (detailUsage.tokens.observedAt) meta("Tokens observed", detailUsage.tokens.observedAt, "neutral");
      } else {
        meta("Tokens", "not reported", "neutral");
      }
      if (detailUsage.tokensLive) meta("Measurement", "in progress; this total is partial", "warning");
      if (detailUsage.speedLive) meta("Speed measurement", "in progress", "warning");
      var speedRows = speedDetailRows(detailUsage.speed);
      for (var speedIndex = 0; speedIndex < speedRows.length; speedIndex++) {
        meta(speedRows[speedIndex].label, speedRows[speedIndex].value, "neutral", speedRows[speedIndex].color);
      }
      meta("Latest activity", progressText(detail.progress, detail.status), failure ? "error" : "blue");
      if (detail.messages.length === 0) detailMeta.appendChild(makeEl("span", null, " · No messages yet."));
      setText(opticsDetailMeta, "Child: " + detail.childId + " · Agent: " + displayAgentKind(detail.agentKind) +
        " · Status: " + childStatusText(detail) + " · Target: " + detail.targetMode +
        (detail.accessMode === "trusted-full-host" ? " · Access: trusted full host" : "") +
        " · Cost: " + costText +
        " · Latest progress snapshot: " + progressText(detail.progress, detail.status) +
        " · Read snapshot; select View activity again to reload.");
      if (detail.activity.length === 0) {
        opticsTimeline.appendChild(makeEl("li", null,
          "No ACP client call stages recorded. This can be an older child; stored messages alone do not prove delivery."));
      }
      if (detail.activityOmitted > 0)
        opticsTimeline.appendChild(makeEl("li", null, detail.activityOmitted +
          " earlier stage entries were omitted from this display; the latest 200 raw entries were considered."));
      for (var a = 0; a < detail.activity.length; a++) {
        var activity = detail.activity[a];
        var stageLine = callMeta(activity, detail.agentKind) + " · Message ID: " + activity.messageId;
        if (activity.sourceTurnId) stageLine += " · Codex turn: " + activity.sourceTurnId;
        if (activity.sourceCallId) stageLine += " · Tool call: " + activity.sourceCallId;
        if (activity.transportRequestId !== null) stageLine += " · ACP request: " + activity.transportRequestId;
        if (activity.transportObservedAt) stageLine += " · Local write observed: " + activity.transportObservedAt;
        if (activity.transportResult) stageLine += " · Local write result: " + activity.transportResult;
        if (activity.error) stageLine += " · Error: " + activity.error;
        var stageItem = makeEl("li", null, stageLine);
        stageItem.style.overflowWrap = "anywhere";
        opticsTimeline.appendChild(stageItem);
      }
      shownMessages = detail.messages;
      messagePage = 0;
      invalidMessageCount = detail.invalidMessages;
      renderStoredMessages();
      convoList.appendChild(makeEl("li", null,
        "Full stored messages are shown once in ACP client calls above; use Older/Newer messages there to navigate."));
      opticsDetail.hidden = false;
    }

    // Best-effort display of the loaded binding, then immutable: agent and
    // target controls lock so follow-up sends continue the same child.
    // Direct-branch acknowledgement is never pre-checked; the user confirms
    // again before a follow-up send to a current-branch child.
    function prefillIdentity(detail) {
      if (detail.agentKind) {
        var known = false;
        for (var i = 0; i < agentSelect.options.length; i++) {
          if (agentSelect.options[i].value === detail.agentKind) {
            known = true;
            break;
          }
        }
        if (!known)
          agentSelect.appendChild(
            makeEl("option", { value: detail.agentKind }, displayAgentKind(detail.agentKind))
          );
        agentSelect.value = detail.agentKind;
      }
      if (detail.targetMode === "isolated-worktree")
        iso.input.checked = true;
      else if (detail.targetMode === "read-only")
        readOnly.input.checked = true;
      else if (detail.targetMode === "current-branch")
        cur.input.checked = true;
      if (detail.targetMode === "isolated-worktree" && detail.sourcePath)
        sourceCheckout.value = detail.sourcePath;
      readOnly.input.disabled = true;
      iso.input.disabled = true;
      cur.input.disabled = true;
      if (detail.targetMode !== "current-branch") ack.disabled = true;
      syncModelOptions();
      refresh();
    }

    function finishRead(result, revealHistory, preserveOutcome) {
      if (!isCurrent()) return;
      reading = false;
      var detail = validChildDetail(
        result,
        String(conversationId),
        readingChildId || ""
      );
      readingChildId = null;
      if (!detail) {
        showPanelStatus(
          detailError,
          "Could not load that child conversation: the host returned no " +
            "usable conversation. No new session was started.", "error"
        );
        refreshReadButtons();
        return;
      }
      showPanelStatus(detailError, "");
      if (revealHistory) history.open = true;
      renderDetail(detail);
      if (selectedCouncilKinds().indexOf(detail.agentKind) !== -1) {
        loadedChild = detail;
        childId = detail.childId;
        slashMenu?.sync?.();
        settleUncertainDraftFromDetail(detail);
        settleQueuedOutcome(detail, result.followUps);
        prefillIdentity(detail);
        if (!preserveOutcome) {
          showSendOutcome("Loaded child conversation: " + detail.childId +
            ". Write a follow-up message and send to continue it.", false);
        }
      } else {
        releaseChildBinding(true);
        requireAgentChoice = true;
        agentSelect.value = "";
        syncAgentOptions();
        if (!preserveOutcome) {
          showSendOutcome("Conversation loaded for inspection. Select its agent in the council to send a follow-up.", false);
        }
      }
      refresh();
      refreshReadButtons();
      loadList();
      // A card action or the unambiguous sole-running-child load may read the
      // conversation. Keep the result reachable without moving the task scroll.
      if (revealHistory) try {
        opticsDetailHeading.focus({ preventScroll: true });
        var panelTop = dlg.getBoundingClientRect().top;
        var detailTop = opticsDetailHeading.getBoundingClientRect().top;
        dlg.scrollTop += detailTop - panelTop - 16;
      } catch (err) {
        // The readable detail remains visible in the panel if focus fails.
      }
    }

    function readExactChild(target, revealHistory, preserveOutcome) {
      if (!isCurrent()) return;
      if (reading || cancelling) return;
      var bridge = readBridge();
      if (!bridge || typeof bridge.read !== "function") {
        showPanelStatus(
          detailError,
          "Reading a conversation is unavailable: the host bridge provides no read method.", "error"
        );
        return;
      }
      if (!target) {
        showPanelStatus(detailError, "Choose an existing child task first.", "warning");
        return;
      }
      reading = true;
      readingChildId = target;
      clearConversation();
      refreshReadButtons();
      showPanelStatus(detailError, "");
      try {
        var ret = bridge.read({ childId: target });
        if (
          ret !== null &&
          typeof ret === "object" &&
          typeof ret.then === "function"
        ) {
          ret.then(function (result) { finishRead(result, revealHistory !== false, preserveOutcome === true); }, function (err) {
            if (!isCurrent()) return;
            reading = false;
            readingChildId = null;
            showPanelStatus(
              detailError,
              "Could not load that child conversation: " +
                (err && err.message ? String(err.message) : "unknown error") +
                " No new session was started.", "error"
            );
            refreshReadButtons();
          });
        } else {
          finishRead(ret, revealHistory !== false, preserveOutcome === true);
        }
      } catch (err) {
        reading = false;
        readingChildId = null;
        showPanelStatus(
          detailError,
          "Could not load that child conversation: " +
            (err && err.message ? String(err.message) : "unknown error") +
            " No new session was started.", "error"
        );
        refreshReadButtons();
      }
    }

    function doRead() {
      readExactChild(childSelect.value || null);
    }

    function finishCancel(result) {
      if (!isCurrent()) return;
      cancelling = false;
      var target = cancellingChildId;
      cancellingChildId = null;
      if (
        result !== null &&
        typeof result === "object" &&
        optId(result.childId) === target &&
        optId(result.status)
      ) {
        var confirmed = result.cancelled === true && result.status === "cancelled";
        var pending = result.pending === true && result.status === "cancelling";
        showPanelStatus(
          cancelStatus,
          "Child task " + result.childId + ": " + result.status +
            (pending && result.error ? " · " + result.error : ""),
          confirmed ? "success" : pending ? "warning" : "error"
        );
        if (loadedChild && loadedChild.childId === target)
          loadedChild.status = result.status;
        loadList();
      } else if (
        result !== null &&
        typeof result === "object" &&
        typeof result.error === "string" &&
        result.error !== ""
      ) {
        showPanelStatus(cancelStatus, "Cancel failed: " + result.error, "error");
      } else {
        showPanelStatus(
          cancelStatus,
          "The host did not confirm cancellation, so nothing is claimed cancelled.", "error"
        );
      }
      refreshReadButtons();
    }

    function doCancel() {
      if (!isCurrent()) return;
      if (cancelling || reading) return;
      var bridge = readBridge();
      if (!bridge || typeof bridge.cancel !== "function") {
        showPanelStatus(
          cancelStatus,
          "Cancel is unavailable: the host bridge provides no cancel method.", "error"
        );
        return;
      }
      var target = loadedChild && childId === loadedChild.childId &&
        (loadedChild.status === "starting" || loadedChild.status === "running")
          ? childId : null;
      if (!target) {
        showPanelStatus(cancelStatus, "Load a running child task before cancelling it.", "warning");
        return;
      }
      cancelling = true;
      cancellingChildId = target;
      refreshReadButtons();
      showPanelStatus(cancelStatus, "");
      try {
        var ret = bridge.cancel({ childId: target });
        if (
          ret !== null &&
          typeof ret === "object" &&
          typeof ret.then === "function"
        ) {
          ret.then(finishCancel, function (err) {
            if (!isCurrent()) return;
            cancelling = false;
            cancellingChildId = null;
            showPanelStatus(
              cancelStatus,
              "Cancel failed: " +
                (err && err.message ? String(err.message) : "unknown error"), "error"
            );
            refreshReadButtons();
          });
        } else {
          finishCancel(ret);
        }
      } catch (err) {
        cancelling = false;
        cancellingChildId = null;
        showPanelStatus(
          cancelStatus,
          "Cancel failed: " +
            (err && err.message ? String(err.message) : "unknown error"), "error"
        );
        refreshReadButtons();
      }
    }

    function selection() {
      var target = null;
      if (readOnly.input.checked) target = "read-only";
      else if (iso.input.checked) target = "isolated-worktree";
      else if (cur.input.checked) target = "current-branch";
      var selectedAgent = agentSelect.value || (loadedChild && loadedChild.agentKind) || null;
      var controller = globalThis.__codexLinuxAcpTurnPicker;
      var councilKinds = selectedCouncilKinds();
      var modelTuple = selectedModelTuple();
      // A follow-up reuses the retained tuple: the config must carry the
      // effective contact target mode, or the host reads the ceiling as
      // read-only and refuses the writable tuple.
      var effectiveTarget = target || (loadedChild && loadedChild.targetMode) || null;
      var agentConfig = childId !== null && loadedChild && loadedChild.childId === childId
        ? { modelId: loadedChild.modelId, effortId: loadedChild.effortId,
          catalogRevision: loadedChild.catalogRevision, runtimeRevision: loadedChild.runtimeRevision,
          ...(effectiveTarget === "isolated-worktree" || effectiveTarget === "current-branch"
            ? { targetMode: effectiveTarget } : {}) }
        : taskKey && selectedAgent && controller && typeof controller.getSelection === "function"
          ? controller.getSelection(taskKey, selectedAgent,
              modelTuple ? modelTuple.modelId : undefined,
              modelTuple ? modelTuple.effortId : undefined) : null;
      return {
        agentKind: agentSelect.value || null,
        councilSelected: selectedAgent !== null && councilKinds.indexOf(selectedAgent) !== -1,
        agentConfig: agentConfig,
        message: (msg.value || "").trim(),
        targetMode: target,
        ack: !!ack.checked,
        sourceCheckout: (sourceCheckout.value || "").trim(),
        projectRoot: taskKey && controller && typeof controller.getProjectRoot === "function"
          ? controller.getProjectRoot(taskKey) : null,
      };
    }

    var pending = false;
    var pendingActionSequence = 0;
    // One idempotency key per launched owner action. A duplicate call for the
    // same dispatch reuses the caller's key; a later intentional Send mints a
    // new one, so two deliberate sends are never collapsed by the host.
    function nextPanelActionKey(prefix) {
      pendingActionSequence += 1;
      return "acp-" + prefix + "-" + Date.now().toString(36) + "-" +
        pendingActionSequence.toString(36) + "-" + Math.random().toString(36).slice(2, 12);
    }
    // Stable host-minted child ID for this open panel. Set once the first
    // send resolves one; later sends include it so they continue the same
    // ACP child task instead of silently creating duplicates. Never an ACP
    // job ID. Dropped when the panel closes; reopening re-establishes it only
    // from an exact host list/read when there is one unambiguous running child.
    var childId = null;
    var lastWasContinuation = false;
    var boundSummaryKey = "";
    function currentTurnControls() {
      return childId !== null && loadedChild?.childId === childId &&
        loadedChild?.status === "running" ? loadedChild.turnControls : null;
    }

    function refresh() {
      if (!isCurrent()) return;
      syncTargetOptions();
      loadGrantedAgents();
      // A matching grant is the authority for a one-click start: display the
      // target and access the host will actually use instead of leaving the
      // panel's default radio (usually read-only) beside a writable start.
      var grantedChoice = childId === null ? grantedStartFor(selection()) : null;
      if (grantedChoice) syncGrantedTarget(grantedChoice);
      var sel = selection();
      var blocked = sendBlocked(sel);
      // The matching grant stays the authority for the panel's target,
      // access and readiness evidence even before a prepared message exists.
      var granted = grantedStartFor(sel);
      prepareGrantReadiness(granted, sel);
      sendBtn.disabled = blocked !== "";
      var turn = currentTurnControls();
      var bridge = readBridge();
      setText(sendBtn, childId === null ? "Submit child task" :
        turn?.messageId ? (sel.message === "/compact" ? "Queue compact" : "Queue follow-up") : "Send follow-up");
      steerBtn.hidden = turn?.steer !== true || typeof bridge?.sendGrantedFollowUp !== "function";
      steerBtn.disabled = steerBtn.hidden || blocked !== "" || sel.message.trim() === "/compact";
      interruptBtn.hidden = turn?.interrupt !== true || typeof bridge?.interruptTurn !== "function";
      interruptBtn.disabled = interruptBtn.hidden || interrupting || pending || cancelling || reading;
      turnActions.hidden = steerBtn.hidden && interruptBtn.hidden;
      var unavailable = !taskKey || !info.hasBridge || info.agents.length === 0 ||
        (info.unavailable && (childId === null || !loadedChild || loadedChild.agentKind === "pi"));
      status.hidden = !unavailable;
      setText(status, !taskKey ? "Start or open a task to use ACP child tasks. You can choose agents for the first prompt in the composer below." :
        unavailable ? describeSendBlock(info, sel) : "");
      var activeReadiness = childId === null ? preparedReadiness.start : preparedReadiness.send;
      var readinessText = activeReadiness && activeReadiness.level ? " · host readiness: " + activeReadiness.level : "";
      if (activeReadiness && activeReadiness.level) {
        sendReason.setAttribute("data-acp-readiness", activeReadiness.level);
        dlg.setAttribute("data-acp-readiness", activeReadiness.level);
        if (activeReadiness.reasons && activeReadiness.reasons.length) {
          sendReason.title = activeReadiness.reasons.join("; ");
        }
      } else {
        sendReason.removeAttribute("data-acp-readiness");
        dlg.removeAttribute("data-acp-readiness");
        sendReason.removeAttribute("title");
      }
      setText(sendReason, !taskKey ? blocked :
        (unavailable ? "Submit is disabled until an agent is available." :
          blocked || (granted ? "Starts with this turn's grant: " + grantedStartText(granted) + readinessText : "")));
      sendBtn.setAttribute("aria-describedby", unavailable ? status.id : sendReason.id);
      history.hidden = !taskKey || !info.hasBridge || !info.hasList;
      refreshListBtn.disabled = !taskKey || listing || !info.hasList;
      opticsRefreshBtn.disabled = !taskKey || listing || !info.hasBridge || !info.hasList;
      warnBox.style.display = cur.input.checked ? "" : "none";
      sourceCheckoutWrap.hidden = !iso.input.checked;
      if (!cur.input.checked) ack.checked = false;
      refreshReadButtons();
    }

    function onDraftChange() {
      syncPicker();
      syncAgentOptions();
      refresh();
    }

    var lastSentRaw = "";
    // Set after an uncertain or unconfirmed follow-up receipt. It blocks a
    // rapid second Send until host evidence tied to that message's own messageId
    // proves its delivery settled (or that it was never dispatched). A fresh read is not evidence.
    var pendingUncertainDraft = null;
    // The retained draft's idempotency key. The host freezes an uncertain receipt
    // under its key, so a resubmission of the same draft reuses the key and cannot
    // deliver twice. A definite outcome, or an edited draft, ends that reuse.
    var retainedAction = null;
    function retainedActionKeyFor(value) {
      return retainedAction !== null && retainedAction.value === value ? retainedAction.key : null;
    }
    // A receipt the host reports as delivered is confirmed even when its accepted flag is
    // false: the bridge always sets accepted as a boolean, so that flag alone does not make
    // a delivered receipt unconfirmed.
    function deliveredReceipt(result) {
      return result.delivered === true || result.stage === "local-write-complete" ||
        result.transportResult === "delivered" ||
        ["delivered", "complete", "response-observed", "local-write-complete"].includes(result.delivery);
    }
    function resultIsUncertain(result) {
      return result !== null && typeof result === "object" && (
        result.uncertain === true || result.transportFailure === true ||
        result.unconfirmed === true || result.delivery === "unconfirmed" ||
        result.delivery === "uncertain" || result.delivery === "invoked-unconfirmed" ||
        result.delivery === "local-write-unconfirmed" || result.stage === "local-write-unconfirmed" ||
        result.status === "unconfirmed");
    }

    function retainUncertainDraft(result) {
      pendingUncertainDraft = {
        childId: optId(result && result.childId),
        messageId: optId(result && result.messageId),
        sentRaw: lastSentRaw,
        retainedValue: msg.value,
        detailBefore: loadedChild,
        keyed: retainedAction !== null && retainedAction.keyed === true,
      };
    }

    function settleUncertainDraftFromDetail(detail) {
      var pending = pendingUncertainDraft;
      if (!pending || !detail || typeof detail !== "object") return;
      if (pending.childId && detail.childId !== pending.childId) return;
      // Settlement is evidence tied to this attempt's own messageId. A fresh detail
      // object proves nothing, and a draft without a messageId has no host evidence
      // tied to it, so it stays held. A settled attempt also retires its retained key.
      if (!pending.messageId) return;
      var activity = Array.isArray(detail.activity) ? detail.activity : [];
      for (var i = 0; i < activity.length; i++) {
        var entry = activity[i];
        if (!entry || entry.messageId !== pending.messageId) continue;
        if (entry.stage === "response-observed" || entry.stage === "complete" ||
            (entry.stage === "failed-unconfirmed" && entry.prelaunchInterrupted === true)) {
          pendingUncertainDraft = null;
          retainedAction = null;
          return;
        }
      }
    }

    function finish(result) {
      if (!isCurrent()) return;
      pending = false;
      if (result === null || typeof result !== "object") {
        result = { transportFailure: true, uncertain: true, error: "The host did not return a receipt." };
      }
      if (childId === null && !resultIsUncertain(result) &&
          !(typeof result.childId === "string" && result.childId !== "") &&
          typeof result.error !== "string" && result.delivery !== "not-dispatched") {
        result.uncertain = true;
      }
      var attemptKey = retainedAction !== null ? retainedAction.key : null;
      if (childId === null && attemptKey && result !== null && typeof result === "object" &&
          (!resultIsUncertain(result) || (typeof result.childId === "string" && result.childId !== ""))) {
        releaseStartAttempt(taskKey, attemptKey);
      }
      if (!resultIsUncertain(result)) retainedAction = null;
      // An uncertain outcome without a child ID keeps the draft, its key and a guard. This
      // covers a transport failure, an uncertain refusal and an unlabelled uncertain result.
      // Each may already have dispatched a start, so none may fall through to a plain
      // failure with Start open.
      if (result !== null && typeof result === "object" && resultIsUncertain(result) &&
          !(typeof result.childId === "string" && result.childId !== "")) {
        // An uncertain start without a child ID is durable: it stays held for this conversation
        // until attempt-tied host evidence releases it, not only for this panel instance.
        retainUncertainDraft(result);
        if (childId === null) readinessKey = "";
        showSendOutcome(childId === null
          ? "Start outcome uncertain. Draft retained; check the activity list before starting again."
          : "Follow-up delivery uncertain. Draft retained; check activity before retrying.", true);
        loadList();
        if (childId !== null) readExactChild(childId, false, true);
        refresh();
        return;
      }
      // A plain host refusal is shown as the refusal, with its stable code. It
      // must not reach the child-ID branches, where a continuation is reported
      // as "delivery unconfirmed". An uncertain refusal keeps its branch.
      if (result !== null && typeof result === "object" && typeof result.error === "string" &&
          result.error !== "" && result.uncertain !== true && result.transportFailure !== true) {
        showSendOutcome("Send failed: " + result.error +
          (typeof result.code === "string" && result.code !== "" ? " (" + result.code + ")" : ""), true);
        refresh();
        return;
      }
      if (
        result !== null &&
        typeof result === "object" &&
        typeof result.childId === "string" &&
        result.childId !== ""
      ) {
        if (childId !== null && result.childId !== childId) {
          showSendOutcome("Send failed: the host changed the child task identity.", true);
        } else if (
          result.uncertain === true || result.transportFailure === true ||
          result.delivery === "invoked-unconfirmed" ||
          result.delivery === "uncertain" || result.delivery === "local-write-unconfirmed"
        ) {
          childId = result.childId;
          lockIdentity();
          retainUncertainDraft(result);
          showSendOutcome("Follow-up delivery uncertain. Draft retained.", true);
          loadList();
          readExactChild(childId, false, true);
        } else if (
          result.unconfirmed === true ||
          result.delivery === "unconfirmed" ||
          result.stage === "local-write-unconfirmed" ||
          result.status === "unconfirmed" ||
          (result.accepted === false && !deliveredReceipt(result)) ||
          (lastWasContinuation &&
            !(result.delivery === "delivered" ||
              result.delivery === "local-write-complete" ||
              result.stage === "local-write-complete" ||
              result.transportResult === "delivered" ||
              result.delivered === true ||
              result.queued === true ||
              result.delivery === "queued" ||
              result.status === "queued" ||
              result.accepted === true ||
              result.status === "accepted" ||
              result.delivery === "pending"))
        ) {
          childId = result.childId;
          lockIdentity();
          retainUncertainDraft(result);
          showSendOutcome("Follow-up delivery unconfirmed. Draft retained.", true);
          loadList();
          readExactChild(childId, false, true);
        } else {
          childId = result.childId;
          lockIdentity();
          var grantedDetails = result.grantedStart && typeof result.grantedStart === "object"
            ? result.grantedStart
            : result.grantedFollowUp && typeof result.grantedFollowUp === "object"
              ? result.grantedFollowUp : null;
          var grantedNote = grantedDetails && typeof grantedDetails.targetMode === "string"
            ? " · " + grantedDetails.targetMode +
              (grantedDetails.accessMode === "trusted-full-host" ? " · trusted full host" : "")
            : "";
          var receiptQueued = result.queued === true || result.delivery === "queued" ||
            result.status === "queued";
          var receiptSettled = result.delivered === true ||
            ["delivered", "response-observed", "complete"].includes(result.delivery);
          var receiptLocal = result.delivery === "local-write-complete" ||
            result.stage === "local-write-complete" || result.transportResult === "delivered";
          var followUpReceipt = !lastWasContinuation
            ? "Child task created: " + childId
            : result.steered === true && result.delivery === "delivered"
              ? "Draft delivered into the running turn."
            : receiptQueued
              ? "Follow-up queued to child task: " + childId + " (not sent to the provider yet)"
              : receiptSettled
                ? "Follow-up settled for child task: " + childId
                : receiptLocal
                  ? "Follow-up delivered to local transport for child task: " + childId +
                    "; provider receipt unconfirmed"
                  : "Follow-up accepted locally for child task: " + childId +
                    "; provider delivery unconfirmed";
          showSendOutcome(followUpReceipt + grantedNote, false);
          queuedSend = receiptQueued && lastWasContinuation && typeof result.messageId === "string"
            ? { childId: childId, messageId: result.messageId, text: followUpReceipt + grantedNote } : null;
          if (lastSentRaw && msg.value === lastSentRaw) {
            msg.value = "";
          } else if (lastSentRaw && msg.value.startsWith(lastSentRaw)) {
            msg.value = msg.value.slice(lastSentRaw.length);
          }
          try {
            document.dispatchEvent(new CustomEvent("codex-acp-child-change", { detail: { taskId: taskKey } }));
          } catch (err) { }
          loadList();
          readExactChild(childId, false, true);
        }
      } else if (
        result !== null &&
        typeof result === "object" &&
        typeof result.error === "string" &&
        result.error !== ""
      ) {
        // Show the host refusal as-is, including its stable code, so a
        // withdrawn grant is distinguishable from a transient failure. The
        // draft and the selection are deliberately retained for the owner's
        // next explicit action.
        var refusalCode =
          typeof result.code === "string" && result.code !== ""
            ? " (" + result.code + ")"
            : "";
        showSendOutcome("Send failed: " + result.error + refusalCode, true);
      } else {
        showSendOutcome(
          "The host did not return a stable child ID, so no child is " +
            "shown. Nothing was fabricated locally.", true
        );
      }
      refresh();
    }

    async function doInterrupt() {
      if (!isCurrent() || interruptBtn.disabled) return;
      var turn = currentTurnControls();
      if (turn?.interrupt !== true || !turn.messageId) return;
      var target = childId;
      interrupting = true;
      showSendOutcome("Interrupt requested. Waiting for the turn to settle…", false);
      refresh();
      refreshReadButtons();
      try {
        var result = await readBridge().interruptTurn({ childId: target, messageId: turn.messageId });
        if (!isCurrent() || childId !== target) return;
        if (result?.interrupted === true && result.sessionRetained === true && result.childId === target) {
          showSendOutcome("Turn interrupted. The session and draft are ready for your follow-up.", false);
        } else {
          showSendOutcome(result?.error || "Interrupt could not be confirmed. Draft retained.", true);
        }
      } catch {
        if (isCurrent() && childId === target)
          showSendOutcome("Interrupt could not be confirmed. Draft retained.", true);
      } finally {
        interrupting = false;
        if (isCurrent() && childId === target) {
          readExactChild(target, false, true);
          refresh();
          refreshReadButtons();
        }
      }
    }

    function doSend(steerTurnMessageId) {
      if (!isCurrent()) return;
      if (pending) return;
      var sel = selection();
      if (sendBlocked(sel) !== "") {
        refresh();
        return;
      }
      var bridge = readBridge();
      if (!bridge || typeof bridge.send !== "function") {
        showSendOutcome("Send is unavailable: the host bridge provides no send method.", true);
        refresh();
        return;
      }
      pending = true;
      var actionIdempotencyKey = retainedActionKeyFor(msg.value) || nextPanelActionKey("d");
      retainedAction = { key: actionIdempotencyKey, value: msg.value, keyed: false };
      // Persist before dispatch so a lost response or panel teardown cannot
      // erase the fact that this conversation may have started a child.
      if (childId === null && !holdStartAttempt(taskKey, actionIdempotencyKey)) {
        pending = false;
        retainedAction = null;
        showSendOutcome("Start is unavailable because its recovery record could not be saved.", true);
        refresh();
        return;
      }
      lastWasContinuation = childId !== null;
      lastSentRaw = msg.value;
      refresh();
      showSendOutcome("", false);
      var payload = {
        conversationId:
          conversationId === null || typeof conversationId === "undefined"
            ? null
            : conversationId,
        agentKind:
          sel.agentKind || (loadedChild && loadedChild.agentKind) || null,
        agentConfig: sel.agentConfig,
        message: sel.message,
        targetMode:
          sel.targetMode || (loadedChild && loadedChild.targetMode) || null,
        acknowledgedDirectBranch:
          (sel.targetMode || (loadedChild && loadedChild.targetMode)) ===
            "current-branch" && sel.ack,
        // Only a new read-only or current-branch child accepts this contextual project. Current-branch
        // creation needs the host-derived checkout; isolated-worktree uses sourceCheckout.
        // Follow-ups bind to the existing child, including older children without a saved project.
        projectRoot: childId === null && (sel.targetMode === "read-only" || sel.targetMode === "current-branch") ? sel.projectRoot : null,
        ...(childId === null && sel.targetMode === "isolated-worktree"
          ? { sourceCheckout: sel.sourceCheckout } : {}),
        ...(childId === null && sel.targetMode === "current-branch" && sel.projectRoot
          ? { sourceCheckout: sel.projectRoot } : {}),
        ...(childId === null ? {} : { childId: childId }),
      };
      // A new child that matches exactly one tuple in the host's current grant
      // starts from that grant: the host derives the target, access, workspace
      // and send details, so the renderer forwards the selected agent, model
      // and effort plus the prepared message. A grant-derived refusal never
      // falls back to the explicit route: the draft and selection are retained
      // and the owner must make a new explicit Send. When no grant covers the
      // task at all, the explicit selection above stays the normal route. A
      // follow-up to an existing session uses the same host-derived contract
      // for its saved settings and granted access, and an older host keeps the
      // explicit send path.
      var grantedStart = grantedStartFor(sel);
      function dispatchFollowUp() {
        if (typeof bridge.sendGrantedFollowUp !== "function") {
          if (steerTurnMessageId != null) {
            return { error: "Steering is unavailable. Draft retained.", delivery: "not-dispatched" };
          }
          return bridge.send(payload);
        }
        var followUp = { conversationId: taskKey, childId: childId, message: sel.message,
          idempotencyKey: actionIdempotencyKey };
        if (typeof steerTurnMessageId === "string") followUp.steerTurnMessageId = steerTurnMessageId;
        if (sel.message === "/compact" && currentTurnControls()?.messageId) followUp.queueCompact = true;
        if (sel.ack === true) followUp.acknowledgedDirectBranch = true;
        if (retainedAction !== null) retainedAction.keyed = true;
        return bridge.sendGrantedFollowUp(followUp);
      }
      function dispatchSend() {
        var activeReadiness = childId === null ? preparedReadiness.start : preparedReadiness.send;
        if (childId !== null || grantedStart === null || typeof bridge.startGrantedChild !== "function") {
          return Promise.resolve(childId !== null ? dispatchFollowUp() : bridge.send(payload)).then(function (result) {
            if (result && typeof result === "object" && activeReadiness) {
              result.workflowReadiness = activeReadiness;
            }
            return result;
          });
        }
        if (retainedAction !== null) retainedAction.keyed = true;
        return Promise.resolve(bridge.startGrantedChild({ conversationId: taskKey,
          agentKind: sel.agentKind, modelId: sel.agentConfig.modelId,
          effortId: sel.agentConfig.effortId, message: sel.message,
          idempotencyKey: actionIdempotencyKey })).then(function (result) {
          if (result && typeof result === "object" && activeReadiness) {
            result.workflowReadiness = activeReadiness;
          }
          // A grant-derived refusal ends this request: the draft and
          // selection stay as they are, the host refusal is shown, and no
          // second request is made. Re-routing automatically would turn
          // withdrawn authority into an explicit send without a new owner
          // action. Only a later explicit Send may use an authorized route.
          return result;
        });
      }
      try {
        var ret = dispatchSend();
        if (ret !== null && typeof ret === "object" && typeof ret.then === "function") {
          ret.then(finish, function (err) {
            finish({
              transportFailure: true,
              uncertain: true,
              error:
                err && err.message ? String(err.message) : "unknown error",
            });
          });
        } else {
          finish(ret);
        }
      } catch (err) {
        finish({
          transportFailure: true,
          uncertain: true,
          error: err && err.message ? String(err.message) : "unknown error",
        });
      }
    }

    function closePanel() {
      if (closed) return { closed: true };
      closed = true;
      stopPoll();
      // Every teardown route — close, Escape, and the remount that reopens
      // this panel for another conversation — disposes the composer's slash
      // menu here, so its document listener cannot outlive the panel.
      if (slashMenu && typeof slashMenu.detach === "function") slashMenu.detach();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("codex-acp-turn-change", onCouncilChange);
      document.removeEventListener("codex-acp-child-change", onCouncilChange);
      document.removeEventListener("codex-acp-inventory-change", onInventoryChange);
      if (activePanel && activePanel.dialog === dlg) activePanel = null;
      if (typeof releasePicker === "function") releasePicker();
      document.removeEventListener("codex-acp-draft-change", onDraftChange);
      dlg.removeEventListener("keydown", onPanelKeydown, true);
      document.removeEventListener("keydown", onPanelKeydown, true);
      dlg.removeEventListener("cancel", onNativeCancel);
      dlg.removeEventListener("close", onNativeClose);
      try {
        if (dlg.open) dlg.close();
      } catch (err) {
        // Fall through to node removal.
      }
      try {
        if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
      } catch (err2) {
        // Panel node already gone.
      }
      if (arguments[0] !== false) {
        try {
          if (opener && opener.isConnected && opener.focus) opener.focus();
        } catch (err3) {
          // Focus restore is best-effort.
        }
      }
      return { closed: true };
    }

    // Escape must dismiss the panel from wherever focus happens to be. A
    // listener bound to the dialog alone only fires while focus is inside it,
    // so an active turn -- which moves focus back to the composer -- left the
    // panel with no keyboard dismissal at all. Listen on the document too, and
    // swallow the key only when it was aimed at the panel: an Escape typed in
    // the app's own UI still reaches the app after this closes the panel.
    function onPanelKeydown(ev) {
      if (!ev || ev.key !== "Escape") return;
      var inside = false;
      try {
        inside = !!(ev.target && dlg.contains(ev.target));
      } catch (err) {
        inside = false;
      }
      if (inside) {
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
        if (ev.target === msg && slashMenu?.dismissIfOpen?.()) return;
      }
      closePanel();
    }

    function onNativeCancel(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      closePanel();
    }

    function onNativeClose() {
      closePanel();
    }

    sendBtn.addEventListener("click", function () { doSend(null); });
    steerBtn.addEventListener("click", function () {
      var messageId = currentTurnControls()?.messageId;
      if (!steerBtn.disabled && typeof messageId === "string") doSend(messageId);
    });
    interruptBtn.addEventListener("click", doInterrupt);
    document.addEventListener("codex-acp-draft-change", onDraftChange);
    agentSelect.addEventListener("change", onAgentChange);
    modelSelect.addEventListener("change", onModelChange);
    readOnly.input.addEventListener("change", refresh);
    msg.addEventListener("input", refresh);
    iso.input.addEventListener("change", refresh);
    cur.input.addEventListener("change", refresh);
    sourceCheckout.addEventListener("input", refresh);
    ack.addEventListener("change", refresh);
    closeBtn.addEventListener("click", closePanel);

    document.body.appendChild(dlg);
    activePanel = {
      taskKey: taskKey,
      dialog: dlg,
      heading: heading,
      opener: opener,
      close: closePanel,
      workflowReadiness: preparedReadiness,
      getWorkflowReadiness: function (wf) {
        return preparedReadiness[wf || (childId === null ? "start" : "send")] || null;
      },
    };
    try { syncPicker(); } catch (err) { releasePicker = null; }
    try { syncAgentOptions(); } catch (err) { agentSelect.disabled = true; }
    try {
      dlg.show();
    } catch (err) {
      try {
        dlg.setAttribute("open", "");
      } catch (err2) {
        // Dialog element remains in place without modal presentation.
      }
    }
    dlg.addEventListener("keydown", onPanelKeydown, true);
    document.addEventListener("keydown", onPanelKeydown, true);
    dlg.addEventListener("cancel", onNativeCancel);
    dlg.addEventListener("close", onNativeClose);
    refreshListBtn.addEventListener("click", loadList);
    opticsRefreshBtn.addEventListener("click", loadList);
    olderMessagesBtn.addEventListener("click", function () {
      if (olderMessagesBtn.disabled) return;
      messagePage += 1;
      renderStoredMessages();
    });
    newerMessagesBtn.addEventListener("click", function () {
      if (newerMessagesBtn.disabled) return;
      messagePage -= 1;
      renderStoredMessages();
    });
    loadBtn.addEventListener("click", doRead);
    childSelect.addEventListener("change", refreshReadButtons);
    cancelBtn.addEventListener("click", doCancel);
    refresh();
    refreshReadButtons();
    loadList();
    document.addEventListener("codex-acp-turn-change", onCouncilChange);
    document.addEventListener("codex-acp-child-change", onCouncilChange);
    document.addEventListener("codex-acp-inventory-change", onInventoryChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    var hostBridge = readBridge();
    if (hostBridge && typeof hostBridge.refreshEligibleAgents === "function") {
      try {
        // Recheck only a selected agent missing from the cached host list.
        // Routine panel opens keep the inventory cache and do not probe CLIs.
        var selectedKinds = selectedCouncilKinds();
        var recheckMissing = !!taskKey && selectedKinds.some(function (kind) {
          return !info.agents.some(function (entry) { return entry.kind === kind; });
        });
        var agentsUpdate = hostBridge.refreshEligibleAgents(recheckMissing ? { refresh: true } : undefined);
        if (agentsUpdate && typeof agentsUpdate.then === "function") {
          agentsUpdate.then(function () {
            if (!isCurrent()) return;
            info = admittedAgents();
            syncAgentOptions();
            refresh();
          }, function () { if (isCurrent()) refresh(); });
        }
      } catch (err) {
        refresh();
      }
    }
    try {
      heading.focus();
    } catch (err3) {
      // Focus placement is best-effort.
    }
    return {
      opened: true,
      available: info.hasBridge && info.agents.length > 0,
      workflowReadiness: preparedReadiness,
      getWorkflowReadiness: function (wf) {
        return preparedReadiness[wf || (childId === null ? "start" : "send")] || null;
      },
    };
  }

  function closePanel() {
    if (typeof document === "undefined" || !document)
      return { closed: false, reason: "no-document" };
    if (!activePanel) return { closed: false, reason: "not-open" };
    return activePanel.close();
  }

  // Small task entry point rendered through the bundle's own jsx runtime.
  // Rendered beside the preserved share action; opens the panel with the
  // locally captured conversationId. Never hidden: with no bridge the panel
  // opens anyway and says so.
  function Entry(props) {
    props = props || {};
    if (props.hideLegacyEntry) return null;
    var jsx = props.jsx;
    var HeaderAction = props.HeaderAction;
    var conversationId =
      typeof props.conversationId === "undefined"
        ? null
        : props.conversationId;
    if (typeof jsx !== "function") return null;
    var entryButton = null;
    function bindEntry(node) {
      if (node) {
        entryButton = node;
        if (activePanel && activePanel.taskKey !==
          (conversationId === null || typeof conversationId === "undefined"
            ? null : String(conversationId))) activePanel.close(false);
        return;
      }
      var previous = entryButton;
      entryButton = null;
      if (!previous) return;
      Promise.resolve().then(function () {
        if (activePanel && activePanel.opener === previous && !previous.isConnected)
          activePanel.close(false);
      });
    }
    function open(ev) {
      if (ev && typeof ev.stopPropagation === "function") {
        try {
          ev.stopPropagation();
        } catch (err) {
          // Continue to open the panel regardless.
        }
      }
      // This button is the panel's disclosure, so it closes what it opened.
      // It is also the one dismissal the app's own overlays cannot cover,
      // because the app owns the header row it sits in.
      var key = conversationId === null || typeof conversationId === "undefined"
        ? null : String(conversationId);
      if (activePanel && activePanel.taskKey === key && activePanel.dialog.isConnected) {
        activePanel.close();
        return;
      }
      if (conversationId === null || typeof conversationId === "undefined" || conversationId === "") {
        try {
          var picker = globalThis.__codexLinuxAcpTurnPicker;
          if (picker && typeof picker.openHomePicker === "function" && picker.openHomePicker()) return;
        } catch (err) { }
      }
      openPanel(conversationId, entryButton || (ev && ev.currentTarget));
    }
    var button = jsx("button", {
      type: "button",
      title: conversationId ? "ACP agents and child tasks" : "Choose ACP agents for the first prompt",
      "aria-label": conversationId ? "Open ACP agents panel" : "Choose ACP agents for the first prompt",
      "aria-haspopup": conversationId ? "dialog" : undefined,
      ref: bindEntry,
      onClick: open,
      style: { marginLeft: "4px", padding: "5px 11px", borderRadius: "7px", cursor: "pointer" },
      children: "ACP",
    });
    if (HeaderAction === null || typeof HeaderAction === "undefined")
      return button;
    return jsx(HeaderAction, {
      actionId: ACTION_ID,
      align: "end",
      order: 101,
      children: button,
    });
  }

  watchClassificationReceipts();
  return {
    version: 1,
    Entry: Entry,
    getState: getState,
    openPanel: openPanel,
    closePanel: closePanel,
    decorateClassificationReceipts: decorateClassificationReceipts,
    getWorkflowReadiness: function (wf) {
      return activePanel && activePanel.getWorkflowReadiness ? activePanel.getWorkflowReadiness(wf) : null;
    },
  };
}

// Project the host's durable child records into a collapsed task-content row.
// This row follows the turn list rather than becoming a synthetic native
// chat message or rollout edit. It must not depend on latestTurnFooter, which
// upstream may omit when no latest turn is actively being rendered.

module.exports = {
  acpTaskUiFactory,
};
