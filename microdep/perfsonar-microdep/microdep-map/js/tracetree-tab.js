/**
 * tracetree-tab.js — ES6 module refactored from perfsonar-tracetree/js/tracetree.js
 *
 * Exports a single function that creates an independent traceroute topology
 * visualisation inside the given container element.  Every piece of state is
 * local to the closure so that multiple instances can coexist on the same page.
 *
 * Removed from original:
 *   - All global variables (tree, positions, slices, mother, ...) — now local.
 *   - URL / onpopstate parameter parsing — params come from function args.
 *   - navigate()          — URL-based date navigation, not needed.
 *   - fetch_and_plot()    — loaded data from a <pre> element (legacy HTML).
 *   - fetch_and_plot_gv() — fetched graphviz text (legacy).
 *   - fetch_and_plot_topo() — fetched pre-built topo JSON (legacy).
 *   - plot_tree()         — parsed graphviz DOT text (legacy).
 *   - plot_trace()        — parsed text table from parent frame (legacy).
 *   - plot_hops() / Highcharts bubble chart — commented out in original.
 *   - get_path()          — extracted path components from URL (legacy).
 *   - update_slice() / update_timeslotOut() — bound to removed slider (#timeslot).
 *   - show_time_slice() / show_time_span() references to removed DOM ids
 *       (timespan, timestart, current_span) — replaced with scoped elements.
 *   - The entire $(document).ready / onpopstate init block.
 *   - Old UI controls (slider, raw_button, summary_button, tracepeers, etc.).
 *   - copy_tree() — empty stub in original.
 */
import { ink_on } from './graph.js';
import { escapeHtml } from './map-lib.js';


export function tracetree_tab(div_id, from, to, time_start, time_end, options = {}) {

    // ── Local aliases for the scoped container id ──────────────────────
    const id = div_id;

    // `to` may name several destinations (an array or a comma-separated list):
    // the tree view shows every route from one host at once. Everything that
    // marks "the destination" consults `is_dest` instead of comparing to `to`.
    const to_list = (Array.isArray(to) ? to : String(to || '').split(','))
        .map(function (h) { return String(h).trim(); }).filter(Boolean);
    const multi = to_list.length > 1;
    // (Looked up by host name, like the other objects made with Object.create(null) in this file:
    // without inherited properties a host may be called "length" or "constructor".)
    const is_dest = Object.create(null);
    to_list.forEach(function (h) { is_dest[h] = true; });
    to = multi ? to_list.join(',') : (to_list[0] || to);
    // Map-supplied status of a leaf (peer): fn(host) -> { color, lines[] } or null
    const leaf_status = typeof options.leaf_status === 'function' ? options.leaf_status : null;

    // ── All mutable state local to this instance ──────────────────────
    let tree = null;            // vis.Network instance
    let positions = [];         // last known node positions
    let timeline = null;        // vis.Timeline instance
    let topology = null;        // { nodes: DataSet, edges: DataSet }

    // Listeners outside the view are dropped, and its graphs destroyed, once the view has left the page
    let root = null;
    const cleanups = [];
    function on_outside(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        cleanups.push(function () { target.removeEventListener(type, fn, opts); });
    }
    function gone() {
        if (!root || root.isConnected) return false;
        cleanups.splice(0).forEach(function (f) { f(); });
        [tree, timeline].forEach(function (g) { if (g) try { g.destroy(); } catch (_) {} });
        return true;
    }

    let mother = { range: 86400 };
    let current_slice = mother;
    let in_slice = mother;
    let slices = [];
    slices.push(mother);

    let update_time = 0;
    const update_interval = 3000;
    let last_rangechange;
    let last_select;

    let last_tr = null;
    let last_tr_bgc;
    let copy_no = 0;

    const msts = 1;
    const slice_default = 10;
    const slide_max = 100;
    const max_parallel = 5;

    let destination = '';

    // ── Params from function arguments (replaces urlParams) ───────────
    const params = {
        from:       from,
        to:         to,
        net:        options.net     || '',
        mahost:     options.mahost  || '',
        api:        options.api     || '',
        'ip-version': options.ip_version,     // unset = all versions (issue #127)
        start:      time_start,
        end:        time_end
    };


    // ====================================================================
    //  Paths view - the same traces laid out by hop (issue #148 follow-up)
    // ====================================================================
    //
    // The force-directed topology places nodes wherever the physics settles, so
    // position carries no meaning and two reloads never agree. A traceroute has
    // an order built in - hop 1, hop 2, ... - and this view uses it: one lane
    // per hop, nodes side by side within the lane, ribbons between lanes whose
    // width is the number of traces that took that link. The dominant route is
    // the thickest band; the alternatives peel off and rejoin around it. Ribbon
    // colour is how much minimum RTT the hop adds, in the three bands hop
    // lengths naturally fall into (access / core / long haul).
    //
    // Two things keep it readable on a long path:
    //
    //  - Orientation. Top-down is the default: it reads like the traceroute
    //    listing itself, and every host name gets a lane of its own to sit in,
    //    written out in full. Left-to-right shows the whole path in one glance
    //    but has to place names in alternating rows above and below the
    //    diagram, tied to their node by a leader line.
    //
    //  - Compaction. A run of hops with no branching at all - one node in, one
    //    node out - carries no shape, only length. Such stretches fold into one
    //    segment ("hops 7-17, 11 hops, +19 ms") that opens on click, so a
    //    23-hop path draws as the handful of lanes where routes actually differ.

    let paths_dirty = true;
    const paths_state = { topN: 6, sel: null, vertical: true, compact: true, expanded: {}, simple: false };
    const P_SRC_ID = '0|source';
    const P_MONO_PX = 6.5;                       // width of one character of the label font

    function paths_short(host) {
        if (/^\d+\*$/.test(host) || /^[\d.]+$/.test(host) || /:/.test(host)) return host;
        return host.split('.')[0];
    }

    // A node is (hop, host), except a destination, which is one leaf however
    // many hops its routes take to get there: the leaf sits in the lane of its
    // longest route and the shorter routes reach down to it.
    const paths_node_id = function (ttl, host) { return is_dest[host] ? 'D|' + host : ttl + '|' + host; };

    // The hops of one traceroute, either as measured or filtered the way the
    // topology's simple view filters: hops that never answered say nothing
    // about where the trace went, and a host that answers again at the next
    // hop is a local loop. The hops that remain keep their own ttl, so a lane
    // still means the same hop number in every route.
    function trace_hops(tr, simple) {
        if (!simple) return tr.val;
        const named = tr.val.filter(function (h) { return h.hostname || h.ip; });
        return named.filter(function (h, i) {
            if (i === 0) return true;
            const p = named[i - 1];
            return (h.hostname || h.ip) !== (p.hostname || p.ip);
        });
    }

    // tr_data -> { nodes, links, routes, band, traces, maxttl }
    function build_paths_model(tr_data, simple) {
        const nodes = {}, links = {}, order_n = [], order_l = [];
        const add_node = function (ttl, host) {
            const id = paths_node_id(ttl, host);
            if (!nodes[id]) {
                nodes[id] = { id: id, ttl: ttl, tmin: ttl, host: host, short: ttl === 0 ? 'source' : paths_short(host), n: 0, rtts: [], star: /\*$/.test(host) };
                order_n.push(id);
            }
            if (ttl > nodes[id].ttl) nodes[id].ttl = ttl;
            if (ttl < nodes[id].tmin) nodes[id].tmin = ttl;
            return nodes[id];
        };
        const src = add_node(0, 'source');
        const routes = {};
        let maxttl = 0, traces = 0;
        for (const tr of tr_data) {
            const w = tr.w || 1;                       // the traces a grouped trace stands for (#315)
            traces += w;
            src.n += w;
            let prev = src, prev_rtt = 0;
            const key = [];
            for (const hop of trace_hops(tr, simple)) {
                const host = hop.hostname || hop.ip || (hop.ttl + '*');
                const node = add_node(hop.ttl, host);
                node.n += w;
                if (typeof hop.rtt === 'number' && isFinite(hop.rtt)) node.rtts.push(hop.rtt);
                const lid = prev.id + '->' + node.id;
                if (!links[lid]) { links[lid] = { id: lid, from: prev.id, to: node.id, n: 0, deltas: [] }; order_l.push(lid); }
                links[lid].n += w;
                if (typeof hop.rtt === 'number' && isFinite(hop.rtt)) {
                    links[lid].deltas.push(Math.max(0, hop.rtt - prev_rtt));
                    prev_rtt = hop.rtt;
                }
                key[hop.ttl - 1] = host;               // by hop, so lanes still line up
                if (hop.ttl > maxttl) maxttl = hop.ttl;
                prev = node;
            }
            const k = key.join(' ');
            if (!routes[k]) routes[k] = { hosts: key, n: 0, prof: {}, nhops: key.filter(Boolean).length };
            routes[k].n += w;
            for (const hop of tr.val) {
                if (typeof hop.rtt === 'number' && isFinite(hop.rtt)) (routes[k].prof[hop.ttl] = routes[k].prof[hop.ttl] || []).push(hop.rtt);
            }
        }
        const median = function (a) { const b = a.slice().sort(function (x, y) { return x - y; }); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
        const out_nodes = order_n.map(function (id) {
            const n = nodes[id];
            return { id: n.id, ttl: n.ttl, tmin: n.tmin, host: n.host, short: n.short, n: n.n, star: n.star,
                     rmin: n.rtts.length ? Math.min.apply(null, n.rtts) : null, rmed: n.rtts.length ? median(n.rtts) : null };
        });
        const out_links = order_l.map(function (id) { const l = links[id]; return { id: l.id, from: l.from, to: l.to, n: l.n, dmin: l.deltas.length ? Math.min.apply(null, l.deltas) : null }; });
        const out_routes = Object.keys(routes).map(function (k) {
            const r = routes[k]; const prof = [0];
            for (let i = 1; i <= r.hosts.length; i++) prof.push(r.prof[i] ? median(r.prof[i]) : null);
            return { hosts: r.hosts, n: r.n, nhops: r.nhops, prof: prof };
        }).sort(function (a, b) { return b.n - a.n; });
        const band = [[0, 0]];
        for (let i = 1; i <= maxttl; i++) {
            let lo = Infinity, hi = -Infinity;
            for (const tr of tr_data) { const h = tr.val[i - 1]; if (h && typeof h.rtt === 'number' && isFinite(h.rtt)) { if (h.rtt < lo) lo = h.rtt; if (h.rtt > hi) hi = h.rtt; } }
            band.push(isFinite(lo) ? [lo, hi] : null);
        }
        const dom = out_routes[0];
        out_routes.forEach(function (r, i) {
            r.idx = i;
            r.links = {}; r.nodes = {}; r.nodes[P_SRC_ID] = true;
            let prev = P_SRC_ID;
            r.hosts.forEach(function (h, j) { const id = paths_node_id(j + 1, h); r.links[prev + '->' + id] = true; r.nodes[id] = true; prev = id; });
            r.diverge = null;
            if (dom) { const m = Math.max(r.hosts.length, dom.hosts.length); for (let q = 0; q < m; q++) { if (r.hosts[q] !== dom.hosts[q]) { r.diverge = q + 1; break; } } }
        });
        return { nodes: out_nodes, links: out_links, routes: out_routes, band: band, traces: traces, maxttl: maxttl };
    }

    // Fold runs of hops that carry no branching into single segments. Returns a
    // view model with lanes (one per surviving hop or segment), nodes and links
    // re-pointed accordingly, and maps from the original ids.
    function compact_paths_model(M) {
        const cols = M.maxttl + 1;
        const byTtl = []; for (let c = 0; c < cols; c++) byTtl.push([]);
        M.nodes.forEach(function (n) { byTtl[n.ttl].push(n); });
        const outN = {}, inN = {};
        M.links.forEach(function (l) { outN[l.from] = (outN[l.from] || 0) + 1; inN[l.to] = (inN[l.to] || 0) + 1; });
        const straight = function (c) {
            if (c <= 0 || c >= cols - 1 || byTtl[c].length !== 1) return false;
            const n = byTtl[c][0];
            return (inN[n.id] || 0) === 1 && (outN[n.id] || 0) === 1 && !n.star;
        };
        // An opened segment stays open as a whole: once its first hop is laid
        // out on its own, the rest must not fold back into a fresh segment.
        const is_open = function (c, e) {
            return Object.keys(paths_state.expanded).some(function (k) {
                const m = /^S\|(\d+)-(\d+)$/.exec(k);
                return m && Number(m[1]) <= e && Number(m[2]) >= c;
            });
        };
        const lanes = [];
        let c = 0;
        while (c < cols) {
            if (paths_state.compact && straight(c)) {
                let e = c;
                while (e + 1 < cols && straight(e + 1)) e++;
                const key = 'S|' + c + '-' + e;
                if (e > c && !is_open(c, e)) { lanes.push({ key: key, from: c, to: e, collapsed: true }); c = e + 1; continue; }
                for (let t = c; t <= e; t++) lanes.push({ key: 'H|' + t, from: t, to: t, collapsed: false });
                c = e + 1; continue;
            }
            lanes.push({ key: 'H|' + c, from: c, to: c, collapsed: false });
            c++;
        }
        const laneOfTtl = {};
        lanes.forEach(function (ln, g) { ln.g = g; for (let t = ln.from; t <= ln.to; t++) laneOfTtl[t] = ln; });

        const idmap = {}, vnodes = [], vnodeById = {};
        lanes.forEach(function (ln) {
            if (!ln.collapsed) {
                byTtl[ln.from].forEach(function (n) {
                    const v = Object.assign({}, n, { g: ln.g, collapsed: false });
                    idmap[n.id] = v.id; vnodes.push(v); vnodeById[v.id] = v;
                });
            } else {
                const first = byTtl[ln.from][0], last = byTtl[ln.to][0];
                let added = 0, known = true;
                M.links.forEach(function (l) {
                    const a = M.nodes.find(function (n) { return n.id === l.from; });
                    if (a && a.ttl >= ln.from && a.ttl < ln.to) { if (l.dmin === null) known = false; else added += l.dmin; }
                });
                const span = ln.to - ln.from + 1;
                const v = { id: ln.key, g: ln.g, ttl: ln.from, host: 'hops ' + ln.from + '–' + ln.to, short: span + ' hops',
                            n: first.n, star: false, rmin: last.rmin, rmed: last.rmed, collapsed: true, span: span, added: known ? added : null,
                            first_host: first.host, last_host: last.host, key: ln.key };
                for (let t = ln.from; t <= ln.to; t++) byTtl[t].forEach(function (n) { idmap[n.id] = v.id; });
                vnodes.push(v); vnodeById[v.id] = v;
            }
        });
        const vlinks = [], vlinkById = {}, linkmap = {};
        M.links.forEach(function (l) {
            const f = idmap[l.from], t = idmap[l.to];
            if (!f || !t || f === t) return;                      // internal to a segment
            const id = f + '->' + t;
            if (!vlinkById[id]) { vlinkById[id] = { id: id, from: f, to: t, n: 0, dmin: null }; vlinks.push(vlinkById[id]); }
            vlinkById[id].n += l.n;
            if (l.dmin !== null) vlinkById[id].dmin = vlinkById[id].dmin === null ? l.dmin : Math.min(vlinkById[id].dmin, l.dmin);
            linkmap[l.id] = id;
        });
        M.routes.forEach(function (r) {
            r.vnodes = {}; r.vlinks = {};
            Object.keys(r.nodes).forEach(function (id) { if (idmap[id]) r.vnodes[idmap[id]] = true; });
            Object.keys(r.links).forEach(function (id) { if (linkmap[id]) r.vlinks[linkmap[id]] = true; });
        });
        return { lanes: lanes, nodes: vnodes, links: vlinks, byId: vnodeById, laneOfTtl: laneOfTtl };
    }

    const paths_bin = function (d) { return d === null || d === undefined ? 'na' : d < 1 ? 'lo' : d < 10 ? 'mid' : 'hi'; };
    const paths_fmt = function (v) { return v === null || v === undefined ? '–' : v >= 100 ? String(Math.round(v)) : v >= 10 ? v.toFixed(1) : v.toFixed(2); };
    const paths_esc = function (x) { return String(x).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
    const P_SEP = ' › ', P_DOT = ' · ', P_ARROW = ' → ', P_DASH = ' – ';

    // Tooltip inside the pane `sfx` (its element is `${sfx}-tip`), placed
    // beside the pointer and flipped to the left near the right edge.
    function tip_show_in(sfx, e, html) {
        const t = el(sfx + '-tip'), pane = el(sfx); if (!t || !pane) return;
        t.innerHTML = html; t.style.display = 'block';
        const box = pane.getBoundingClientRect();
        let x = e.clientX - box.left + pane.scrollLeft + 14, y = e.clientY - box.top + pane.scrollTop + 14;
        if (e.clientX + 14 + t.offsetWidth > box.right - 8) x = Math.max(8, x - t.offsetWidth - 28);
        t.style.left = x + 'px'; t.style.top = y + 'px';
    }
    function tip_hide_in(sfx) { const t = el(sfx + '-tip'); if (t) t.style.display = 'none'; }
    function paths_tip_show(e, html) { tip_show_in('paths', e, html); }
    function paths_tip_hide() { tip_hide_in('paths'); }

    function lane_label(ln) {
        if (ln.from === 0) return 'src';
        return ln.collapsed ? (ln.from + '–' + ln.to) : String(ln.from);
    }

    function render_paths() {
        const pane = el('paths');
        if (!pane || !in_slice || !in_slice.tr_data) return;
        const M = build_paths_model(in_slice.tr_data, paths_state.simple);
        const svg = el('paths-svg'), prof = el('paths-prof');
        let cbf = false; try { cbf = localStorage.getItem('microdep-cbf') === '1'; } catch (_) { /* private mode */ }
        pane.classList.toggle('is-cbf', cbf);
        pane.classList.toggle('is-vertical', !!paths_state.vertical);

        if (!M.routes.length) {
            svg.innerHTML = ''; prof.innerHTML = '';
            el('paths-table').querySelector('tbody').innerHTML = '';
            el('paths-note').textContent = 'No traceroutes in this period.';
            paths_dirty = false;
            return;
        }

        const V = compact_paths_model(M);
        const lanes = V.lanes, G = lanes.length, byId = V.byId;
        const byLane = []; for (let g = 0; g < G; g++) byLane.push([]);
        V.nodes.forEach(function (n) { byLane[n.g].push(n); });
        const outL = {}, inL = {};
        V.links.forEach(function (l) { (outL[l.from] = outL[l.from] || []).push(l); (inL[l.to] = inL[l.to] || []).push(l); });
        const vertical = !!paths_state.vertical;

        // ---- order nodes within lanes (barycenter, three sweeps) ----
        byLane.forEach(function (arr) { arr.sort(function (a, b) { return b.n - a.n; }); arr.forEach(function (n, i) { n.order = i; }); });
        const sweep = function (forward) {
            for (let k = 1; k < G; k++) {
                const g = forward ? k : G - 1 - k;
                byLane[g].forEach(function (n) {
                    const ls = forward ? (inL[n.id] || []) : (outL[n.id] || []);
                    let sum = 0, w = 0;
                    ls.forEach(function (l) { const o = byId[forward ? l.from : l.to]; sum += o.order * l.n; w += l.n; });
                    n.bary = w ? sum / w : n.order;
                });
                byLane[g].sort(function (a, b) { return (a.bary - b.bary) || (b.n - a.n); });
                byLane[g].forEach(function (n, i) { n.order = i; });
            }
        };
        sweep(true); sweep(false); sweep(true);

        // ---- labels ----
        const node_label = function (n) {
            if (n.ttl === 0 && !n.collapsed) return 'source';
            if (n.collapsed) return n.span + ' hops' + (n.added !== null ? ' · +' + paths_fmt(n.added) + ' ms' : '');
            if (vertical) return (multi && !is_dest[n.host]) ? n.short : n.host;   // the tree keeps full names for its leaves only
            return n.short.length > 22 ? n.short.slice(0, 21) + '…' : n.short;
        };
        V.nodes.forEach(function (n) { n.label = node_label(n); n.labelW = n.label.length * P_MONO_PX; });

        // ---- geometry in flow coordinates: "along" the path, "across" it ----
        const nodeT = 10;                                 // node thickness along the flow
        const maxBand = multi ? 40 : 30, gapBase = 10;
        const scroller = el('paths-scroll1');
        const availAcrossTotal = Math.max(400, scroller.clientWidth - 24);
        let scale = maxBand / M.traces;                   // a band, never a slab
        // Ribbon widths are proportional to the trace count, but never below a
        // visible line: a branch carrying one trace in a hundred would otherwise
        // be a hairline that vanishes where it leaves the main band. A node's
        // band is then whatever its ribbons need on either side.
        const minW = 3;
        V.links.forEach(function (l) { l.w = Math.max(minW, l.n * scale); });
        V.nodes.forEach(function (n) {
            const sum = function (ls) { return (ls || []).reduce(function (t, l) { return t + l.w; }, 0); };
            n.b = Math.max(4, n.n * scale, sum(outL[n.id]), sum(inL[n.id]));   // band width across the flow
            if (multi && is_dest[n.host]) n.b = Math.max(n.b, 16);            // a leaf carries a colour: keep it visible
        });

        // Alternating label rows are only needed left-to-right; top-down puts the
        // name beside the node, so the lane just has to be wide enough for it.
        const LH = 13;
        let topArea = 0, botArea = 0;
        if (!vertical) {
            let maxTop = 0, maxBot = 0;
            byLane.forEach(function (arr, g) {
                if (arr.length === 1) { arr[0].row = (g % 2 === 0) ? 'top' : 'bot'; arr[0].slot = 0; }
                else { const half = Math.ceil(arr.length / 2); arr.forEach(function (n, i) { if (i < half) { n.row = 'top'; n.slot = half - 1 - i; } else { n.row = 'bot'; n.slot = i - half; } }); }
                let t = 0, b = 0; arr.forEach(function (n) { if (n.row === 'top') t++; else b++; });
                maxTop = Math.max(maxTop, t); maxBot = Math.max(maxBot, b);
            });
            topArea = 26 + LH * maxTop; botArea = 22 + LH * maxBot;
        }

        // lane pitch along the flow, and the extent across it
        let pitch, acrossExtent, padAlong0 = vertical ? 22 : topArea, padAlong1 = vertical ? 22 : botArea;
        const padAcross0 = vertical ? 44 : 40, padAcross1 = vertical ? 24 : 40;
        if (vertical) {
            pitch = 44;
            // widest lane decides the drawing width: bands + gaps + the names beside them
            let widest = 0;
            byLane.forEach(function (arr) { let w = 0; arr.forEach(function (n, i) { w += n.b + 8 + n.labelW + (i < arr.length - 1 ? 26 : 0); }); widest = Math.max(widest, w); });
            acrossExtent = Math.max(availAcrossTotal - padAcross0 - padAcross1, widest);
        } else {
            let tallest = 0;
            byLane.forEach(function (arr) { tallest = Math.max(tallest, arr.reduce(function (t, n) { return t + n.b; }, 0) + gapBase * (arr.length - 1)); });
            acrossExtent = Math.max(150, Math.round(tallest * 2.2 + 40));
            pitch = Math.max(96, Math.floor((availAcrossTotal - padAcross0 - padAcross1) / Math.max(1, G - 1)));
        }
        const alongLen = padAlong0 + pitch * (G - 1) + nodeT + padAlong1;
        const acrossLen = padAcross0 + acrossExtent + padAcross1;

        // place nodes: along = lane, across = stacked within the lane, centred
        byLane.forEach(function (arr, g) {
            const along = padAlong0 + g * pitch;
            let total = 0;
            arr.forEach(function (n, i) { total += n.b + (vertical ? (8 + n.labelW) : 0) + (i < arr.length - 1 ? (vertical ? 26 : gapBase) : 0); });
            let a = padAcross0 + (vertical ? Math.max(0, (acrossExtent - total) / 2) : (acrossExtent - total) / 2);
            arr.forEach(function (n) { n.along = along; n.a0 = a; n.a1 = a + n.b; a += n.b + (vertical ? (8 + n.labelW + 26) : gapBase); });
        });
        // link slots along each node's band, centred when the ribbons on one
        // side need less than the band (the minimum width can make the two
        // sides differ by a few pixels)
        V.nodes.forEach(function (n) {
            const outs = (outL[n.id] || []).slice().sort(function (a, b) { return byId[a.to].a0 - byId[b.to].a0; });
            let off = (n.b - outs.reduce(function (t, l) { return t + l.w; }, 0)) / 2;
            outs.forEach(function (l) { l.s0 = n.a0 + off; l.s1 = l.s0 + l.w; off += l.w; });
            const ins = (inL[n.id] || []).slice().sort(function (a, b) { return byId[a.from].a0 - byId[b.from].a0; });
            off = (n.b - ins.reduce(function (t, l) { return t + l.w; }, 0)) / 2;
            ins.forEach(function (l) { l.t0 = n.a0 + off; l.t1 = l.t0 + l.w; off += l.w; });
        });

        // flow -> screen
        const X = function (along, across) { return vertical ? across : along; };
        const Y = function (along, across) { return vertical ? along : across; };
        const W = vertical ? acrossLen : alongLen, H = vertical ? alongLen : acrossLen;

        // ---- draw ----
        const dstIds = {};
        M.routes.forEach(function (r) {
            for (let t = r.hosts.length; t >= 1; t--) {          // last hop present, holes skipped
                const last = r.hosts[t - 1];
                if (!last) continue;
                if (is_dest[last]) { const id = paths_node_id(t, last); if (byId[id]) dstIds[id] = true; }
                break;
            }
        });
        let out = '';
        lanes.forEach(function (ln, g) {
            const along = padAlong0 + g * pitch + nodeT / 2;
            if (vertical) {
                out += '<line class="tp-grid" x1="' + padAcross0 + '" x2="' + (acrossLen - padAcross1) + '" y1="' + along + '" y2="' + along + '"></line>';
                out += '<text class="tp-tick" x="' + (padAcross0 - 8) + '" y="' + (along + 3.5) + '" text-anchor="end">' + lane_label(ln) + '</text>';
            } else {
                out += '<line class="tp-grid" x1="' + along + '" x2="' + along + '" y1="' + (topArea - 4) + '" y2="' + (H - botArea + 4) + '"></line>';
                out += '<text class="tp-tick" x="' + along + '" y="' + (topArea - 12) + '" text-anchor="middle">' + lane_label(ln) + '</text>';
            }
        });
        V.links.forEach(function (l) {
            const a = byId[l.from], b = byId[l.to];
            const al0 = a.along + nodeT, al1 = b.along, alm = (al0 + al1) / 2;
            let d;
            if (vertical) {
                d = 'M' + l.s0 + ',' + al0 + ' C' + l.s0 + ',' + alm + ' ' + l.t0 + ',' + alm + ' ' + l.t0 + ',' + al1 +
                    ' L' + l.t1 + ',' + al1 + ' C' + l.t1 + ',' + alm + ' ' + l.s1 + ',' + alm + ' ' + l.s1 + ',' + al0 + ' Z';
            } else {
                d = 'M' + al0 + ',' + l.s0 + ' C' + alm + ',' + l.s0 + ' ' + alm + ',' + l.t0 + ' ' + al1 + ',' + l.t0 +
                    ' L' + al1 + ',' + l.t1 + ' C' + alm + ',' + l.t1 + ' ' + alm + ',' + l.s1 + ' ' + al0 + ',' + l.s1 + ' Z';
            }
            out += '<path class="tp-ribbon ' + paths_bin(l.dmin) + (l.w <= minW ? ' thin' : '') + '" data-key="' + paths_esc(l.id) + '" d="' + d + '"></path>';
        });
        V.nodes.forEach(function (n) {
            const cls = ['tp-node', (n.ttl === 0 && !n.collapsed) ? 'src' : '', dstIds[n.id] ? 'dst' : '', n.star ? 'star' : '', n.collapsed ? 'seg' : ''].filter(Boolean).join(' ');
            const rx = X(n.along, n.a0), ry = Y(n.along, n.a0);
            const rw = vertical ? n.b : nodeT, rh = vertical ? nodeT : n.b;
            let lbl = '', leader = '';
            if (vertical) {
                lbl = '<text class="tp-lbl" x="' + (n.a1 + 8) + '" y="' + (n.along + nodeT / 2 + 3.5) + '">' + paths_esc(n.label) + '</text>';
            } else {
                const cx = n.along + nodeT / 2;
                let ly;
                if (n.row === 'top') { ly = topArea - 10 - n.slot * LH; leader = '<line class="tp-leader" x1="' + cx + '" x2="' + cx + '" y1="' + (ly + 3) + '" y2="' + n.a0 + '"></line>'; }
                else { ly = H - botArea + 16 + n.slot * LH; leader = '<line class="tp-leader" x1="' + cx + '" x2="' + cx + '" y1="' + n.a1 + '" y2="' + (ly - 9) + '"></line>'; }
                lbl = '<text class="tp-lbl" x="' + cx + '" y="' + ly + '" text-anchor="middle">' + paths_esc(n.label) + '</text>';
            }
            // In the tree view a leaf takes the colour its link has on the map
            let leafStyle = '';
            if (dstIds[n.id] && leaf_status) { const st = leaf_status(n.host); if (st && st.color) leafStyle = ' style="fill:' + paths_esc(st.color) + '"'; }
            out += '<g class="' + cls + '" data-id="' + paths_esc(n.id) + '">' + leader +
                   '<rect x="' + rx + '" y="' + ry + '" width="' + rw + '" height="' + rh + '" rx="2"' + leafStyle + '></rect>' + lbl + '</g>';
        });
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('width', W); svg.setAttribute('height', H);
        svg.innerHTML = out;

        const linkById = {}; V.links.forEach(function (l) { linkById[l.id] = l; });
        const host_of = function (n) { return (n.ttl === 0 && !n.collapsed) ? from : (n.collapsed ? n.first_host + P_ARROW + n.last_host : n.host); };
        svg.querySelectorAll('.tp-ribbon').forEach(function (pth) {
            const l = linkById[pth.dataset.key];
            pth.addEventListener('mousemove', function (e) {
                paths_tip_show(e, '<div class="mono">' + paths_esc(host_of(byId[l.from])) + '<span class="k">' + P_ARROW + '</span>' + paths_esc(host_of(byId[l.to])) + '</div>' +
                    '<div><span class="k">traces</span> <span class="mono">' + l.n + '</span><span class="k">' + P_DOT + 'hop adds</span> <span class="mono">' + (l.dmin === null ? 'no reply' : '+' + paths_fmt(l.dmin) + ' ms') + '</span></div>');
            });
            pth.addEventListener('mouseleave', paths_tip_hide);
        });
        svg.querySelectorAll('.tp-node').forEach(function (g) {
            const n = byId[g.dataset.id];
            g.addEventListener('mousemove', function (e) {
                if (n.collapsed) {
                    paths_tip_show(e, '<div class="mono">' + paths_esc(n.first_host) + '<span class="k">' + P_ARROW + '…' + P_ARROW + '</span>' + paths_esc(n.last_host) + '</div>' +
                        '<div><span class="k">hops</span> <span class="mono">' + n.ttl + '–' + (n.ttl + n.span - 1) + '</span><span class="k">' + P_DOT + 'no branching' + P_DOT + 'adds</span> <span class="mono">' + (n.added === null ? '?' : '+' + paths_fmt(n.added) + ' ms') + '</span></div>' +
                        '<div class="k">click to open</div>');
                } else {
                    const st = (dstIds[n.id] && leaf_status) ? leaf_status(n.host) : null;
                    paths_tip_show(e, '<div class="mono">' + paths_esc(n.ttl === 0 ? from : n.host) + '</div>' +
                        '<div><span class="k">hop</span> <span class="mono">' + (n.ttl === 0 ? 'source' : (n.tmin !== undefined && n.tmin !== n.ttl ? n.tmin + '–' + n.ttl : n.ttl)) + '</span><span class="k">' + P_DOT + 'seen in</span> <span class="mono">' + n.n + '</span> <span class="k">of ' + M.traces + '</span></div>' +
                        (n.rmin !== null ? '<div><span class="k">min RTT</span> <span class="mono">' + paths_fmt(n.rmin) + ' ms</span><span class="k">' + P_DOT + 'median</span> <span class="mono">' + paths_fmt(n.rmed) + ' ms</span></div>' : '') +
                        (st && st.lines ? st.lines.map(function (l) { return '<div><span class="k">' + paths_esc(l.k) + '</span> <span class="mono">' + paths_esc(l.v) + '</span></div>'; }).join('') : ''));
                }
            });
            g.addEventListener('mouseleave', paths_tip_hide);
            if (n.collapsed) g.addEventListener('click', function () { paths_state.expanded[n.key] = true; paths_tip_hide(); render_paths(); });
        });

        // ---- latency profile on the same lanes ----
        const allVals = [];
        M.band.forEach(function (b) { if (b) { allVals.push(b[0], b[1]); } });
        M.routes.forEach(function (r) { r.prof.forEach(function (v) { if (v !== null) allVals.push(v); }); });
        const yMin = 0.05, yMax = Math.max(1, Math.max.apply(null, allVals)) * 1.25;
        const lanePos = function (g) { return padAlong0 + g * pitch + nodeT / 2; };
        const ttlLane = function (ttl) { const ln = V.laneOfTtl[ttl]; return ln ? ln.g : null; };
        // per lane, the hop whose values it shows: the exit hop of a segment
        const laneTtl = lanes.map(function (ln) { return ln.to; });
        const shown = paths_state.topN ? M.routes.slice(0, paths_state.topN) : M.routes;
        const dom = M.routes[0];
        let po = '';
        if (vertical) {
            const PW = 300, pL = 46, pR = 16;
            const vx = function (v) { const vv = Math.max(yMin, v); return pL + (PW - pL - pR) * ((Math.log10(vv) - Math.log10(yMin)) / (Math.log10(yMax) - Math.log10(yMin))); };
            [0.1, 1, 10, 100, 1000].forEach(function (t) {
                if (t > yMax) return;
                po += '<line class="tp-grid" x1="' + vx(t) + '" x2="' + vx(t) + '" y1="' + (padAlong0 - 4) + '" y2="' + (alongLen - padAlong1 + 4) + '"></line>' +
                      '<text class="tp-ylab" x="' + vx(t) + '" y="' + (padAlong0 - 10) + '" text-anchor="middle">' + t + ' ms</text>';
            });
            lanes.forEach(function (ln, g) { po += '<line class="tp-grid" x1="' + pL + '" x2="' + (PW - pR) + '" y1="' + lanePos(g) + '" y2="' + lanePos(g) + '"></line><text class="tp-tick" x="' + (pL - 8) + '" y="' + (lanePos(g) + 3.5) + '" text-anchor="end">' + lane_label(ln) + '</text>'; });
            let hiPath = '', loPts = [];
            lanes.forEach(function (ln, g) { const b = M.band[laneTtl[g]]; if (!b) return; hiPath += (hiPath ? 'L' : 'M') + vx(b[1]) + ',' + lanePos(g) + ' '; loPts.push(vx(b[0]) + ',' + lanePos(g)); });
            if (hiPath) po += '<path class="tp-band" d="' + hiPath + ' L' + loPts.reverse().join(' L') + ' Z"></path>';
            const lineOf = function (r) { let d = ''; lanes.forEach(function (ln, g) { const v = r.prof[laneTtl[g]]; if (v === null || v === undefined) return; d += (d ? 'L' : 'M') + vx(g === 0 ? yMin : v) + ',' + lanePos(g) + ' '; }); return d; };
            shown.slice().reverse().forEach(function (r) { if (r.idx === 0) return; po += '<path class="tp-line' + (paths_state.sel === r.idx ? ' sel' : '') + '" d="' + lineOf(r) + '"></path>'; });
            po += '<path class="tp-line dom" d="' + lineOf(dom) + '"></path>';
            lanes.forEach(function (ln, g) { if (g === 0) return; const v = dom.prof[laneTtl[g]]; if (v === null || v === undefined) return; po += '<circle class="tp-pt" cx="' + vx(v) + '" cy="' + lanePos(g) + '" r="3.5"></circle>'; });
            if (paths_state.sel !== null && paths_state.sel !== 0) lanes.forEach(function (ln, g) { if (g === 0) return; const v = M.routes[paths_state.sel].prof[laneTtl[g]]; if (v === null || v === undefined) return; po += '<circle class="tp-pt sel" cx="' + vx(v) + '" cy="' + lanePos(g) + '" r="3.5"></circle>'; });
            po += '<line class="tp-xh" x1="' + pL + '" x2="' + (PW - pR) + '" y1="0" y2="0"></line>';
            prof.setAttribute('viewBox', '0 0 ' + PW + ' ' + alongLen); prof.setAttribute('width', PW); prof.setAttribute('height', alongLen);
        } else {
            const PH = 230, pT = 14, pB = 26, pL = padAcross0;
            const vy = function (v) { const vv = Math.max(yMin, v); return pT + (PH - pT - pB) * (1 - (Math.log10(vv) - Math.log10(yMin)) / (Math.log10(yMax) - Math.log10(yMin))); };
            [0.1, 1, 10, 100, 1000].forEach(function (t) {
                if (t > yMax) return;
                po += '<line class="tp-grid" x1="' + pL + '" x2="' + (W - padAcross1 + 20) + '" y1="' + vy(t) + '" y2="' + vy(t) + '"></line>' +
                      '<text class="tp-ylab" x="' + (pL - 6) + '" y="' + (vy(t) + 3.5) + '" text-anchor="end">' + t + ' ms</text>';
            });
            po += '<line class="tp-axis" x1="' + pL + '" x2="' + (W - padAcross1 + 20) + '" y1="' + (PH - pB) + '" y2="' + (PH - pB) + '"></line>';
            lanes.forEach(function (ln, g) { po += '<text class="tp-tick" x="' + lanePos(g) + '" y="' + (PH - pB + 15) + '" text-anchor="middle">' + lane_label(ln) + '</text>'; });
            let top = '', bot = [];
            lanes.forEach(function (ln, g) { const b = M.band[laneTtl[g]]; if (!b) return; top += (top ? 'L' : 'M') + lanePos(g) + ',' + vy(b[1]) + ' '; bot.push(lanePos(g) + ',' + vy(b[0])); });
            if (top) po += '<path class="tp-band" d="' + top + ' L' + bot.reverse().join(' L') + ' Z"></path>';
            const lineOf = function (r) { let d = ''; lanes.forEach(function (ln, g) { const v = r.prof[laneTtl[g]]; if (v === null || v === undefined) return; d += (d ? 'L' : 'M') + lanePos(g) + ',' + vy(g === 0 ? yMin : v) + ' '; }); return d; };
            shown.slice().reverse().forEach(function (r) { if (r.idx === 0) return; po += '<path class="tp-line' + (paths_state.sel === r.idx ? ' sel' : '') + '" d="' + lineOf(r) + '"></path>'; });
            po += '<path class="tp-line dom" d="' + lineOf(dom) + '"></path>';
            lanes.forEach(function (ln, g) { if (g === 0) return; const v = dom.prof[laneTtl[g]]; if (v === null || v === undefined) return; po += '<circle class="tp-pt" cx="' + lanePos(g) + '" cy="' + vy(v) + '" r="3.5"></circle>'; });
            if (paths_state.sel !== null && paths_state.sel !== 0) lanes.forEach(function (ln, g) { if (g === 0) return; const v = M.routes[paths_state.sel].prof[laneTtl[g]]; if (v === null || v === undefined) return; po += '<circle class="tp-pt sel" cx="' + lanePos(g) + '" cy="' + vy(v) + '" r="3.5"></circle>'; });
            po += '<line class="tp-xh" x1="0" x2="0" y1="' + pT + '" y2="' + (PH - pB) + '"></line>';
            prof.setAttribute('viewBox', '0 0 ' + W + ' ' + PH); prof.setAttribute('width', W); prof.setAttribute('height', PH);
        }
        prof.innerHTML = po;
        prof.onmousemove = function (e) {
            const pt = prof.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
            const q = pt.matrixTransform(prof.getScreenCTM().inverse());
            const pos = vertical ? q.y : q.x;
            const g = Math.max(0, Math.min(G - 1, Math.round((pos - padAlong0 - nodeT / 2) / pitch)));
            const xh = prof.querySelector('.tp-xh'); xh.style.display = 'block';
            if (vertical) { xh.setAttribute('y1', lanePos(g)); xh.setAttribute('y2', lanePos(g)); } else { xh.setAttribute('x1', lanePos(g)); xh.setAttribute('x2', lanePos(g)); }
            const r = paths_state.sel !== null ? M.routes[paths_state.sel] : dom; const t = laneTtl[g]; const b = M.band[t];
            paths_tip_show(e, '<div><span class="k">hop</span> <span class="mono">' + (t === 0 ? 'source' : t) + '</span><span class="k">' + P_DOT + '</span><span class="mono">' + paths_esc(t === 0 ? from : (r.hosts[t - 1] || '–')) + '</span></div>' +
                '<div><span class="k">' + (paths_state.sel !== null && paths_state.sel !== 0 ? 'selected route' : 'dominant route') + ' median</span> <span class="mono">' + paths_fmt(t === 0 ? 0 : r.prof[t]) + ' ms</span></div>' +
                (b ? '<div><span class="k">all traces</span> <span class="mono">' + paths_fmt(b[0]) + P_DASH + paths_fmt(b[1]) + ' ms</span></div>' : ''));
        };
        prof.onmouseleave = function () { const xh = prof.querySelector('.tp-xh'); if (xh) xh.style.display = 'none'; paths_tip_hide(); };

        // ---- routes table ----
        const tb = el('paths-table').querySelector('tbody');
        el('paths-note').textContent = paths_state.topN
            ? 'showing ' + shown.length + ' of ' + M.routes.length + P_DOT + 'the dominant route carries ' + dom.n + ' of ' + M.traces + ' traces'
            : 'all ' + M.routes.length + ' routes';
        tb.innerHTML = shown.map(function (r) {
            const share = r.n / M.traces * 100;
            const shown_hosts = [];
            r.hosts.forEach(function (h, i) {
                const sh = paths_short(h);
                shown_hosts.push((r.diverge !== null && i + 1 >= r.diverge && h !== dom.hosts[i]) ? '<b>' + paths_esc(sh) + '</b>' : paths_esc(sh));
            });
            const route = shown_hosts.join(P_SEP);
            return '<tr class="tp-rt' + (paths_state.sel === r.idx ? ' sel' : '') + '" data-r="' + r.idx + '"><td class="num">' + (r.idx + 1) + '</td>' +
                '<td><span class="tp-share" style="width:' + Math.max(4, share * 2.2) + 'px"></span>' + share.toFixed(0) + '%</td>' +
                '<td class="num">' + r.n + '</td><td class="num">' + (r.nhops !== undefined ? r.nhops : r.hosts.length) + '</td>' +
                '<td>' + (r.idx === 0 ? '<span class="tp-muted">dominant route</span>' : (r.diverge ? 'hop ' + r.diverge : '–')) + '</td>' +
                '<td class="num">' + paths_fmt(r.prof[r.prof.length - 1]) + ' ms</td>' +
                '<td class="route" title="' + paths_esc(r.hosts.filter(Boolean).join(P_SEP)) + '">' + route + '</td></tr>';
        }).join('');
        tb.querySelectorAll('tr.tp-rt').forEach(function (tr) {
            tr.addEventListener('click', function () { const i = Number(tr.dataset.r); paths_state.sel = (paths_state.sel === i) ? null : i; render_paths(); });
        });

        // ---- focus ----
        svg.classList.toggle('has-focus', paths_state.sel !== null);
        if (paths_state.sel !== null) {
            const r = M.routes[paths_state.sel];
            svg.querySelectorAll('.tp-ribbon').forEach(function (pth) { pth.classList.toggle('on', !!r.vlinks[pth.dataset.key]); });
            svg.querySelectorAll('.tp-node').forEach(function (g) { g.classList.toggle('on', !!r.vnodes[g.dataset.id]); });
        }
        paths_dirty = false;
        void ttlLane;
    }

    // The Full / Simple pair sits in both the Paths and the Timeline bar and
    // drives the same filter, so a route keeps its number in both views.
    function bind_simple_pair(sfx, redraw) {
        const fb = el(sfx + '-full'), sb = el(sfx + '-simple');
        if (!fb || !sb) return;
        const set = function (on) {
            if (paths_state.simple === on) return;
            paths_state.simple = on;
            paths_state.sel = null;
            paths_state.expanded = {};
            sync_simple_pair();
            paths_dirty = true; tline_dirty = true;
            redraw();
        };
        fb.addEventListener('click', function () { set(false); });
        sb.addEventListener('click', function () { set(true); });
    }

    function sync_simple_pair() {
        ['paths', 'tline'].forEach(function (sfx) {
            const fb = el(sfx + '-full'), sb = el(sfx + '-simple');
            if (!fb || !sb) return;
            fb.setAttribute('aria-pressed', paths_state.simple ? 'false' : 'true');
            sb.setAttribute('aria-pressed', paths_state.simple ? 'true' : 'false');
        });
    }

    function paths_tab_active() {
        const p = el('paths');
        return !!(p && p.getAttribute('aria-hidden') !== 'true' && p.offsetParent !== null);
    }

    function bind_paths_controls() {
        const press = function (on, off) { on.setAttribute('aria-pressed', 'true'); off.setAttribute('aria-pressed', 'false'); };
        const topBtn = el('paths-top'), allBtn = el('paths-all');
        if (topBtn && allBtn) {
            topBtn.addEventListener('click', function () { paths_state.topN = 6; press(topBtn, allBtn); render_paths(); });
            allBtn.addEventListener('click', function () { paths_state.topN = 0; press(allBtn, topBtn); render_paths(); });
        }
        const vBtn = el('paths-vert'), hBtn = el('paths-horiz');
        if (vBtn && hBtn) {
            vBtn.addEventListener('click', function () { paths_state.vertical = true; press(vBtn, hBtn); render_paths(); });
            hBtn.addEventListener('click', function () { paths_state.vertical = false; press(hBtn, vBtn); render_paths(); });
        }
        const cBtn = el('paths-compact'), eBtn = el('paths-every');
        if (cBtn && eBtn) {
            cBtn.addEventListener('click', function () { paths_state.compact = true; paths_state.expanded = {}; press(cBtn, eBtn); render_paths(); });
            eBtn.addEventListener('click', function () { paths_state.compact = false; press(eBtn, cBtn); render_paths(); });
        }
        bind_simple_pair('paths', function () { if (paths_tab_active()) render_paths(); });
        const s1 = el('paths-scroll1'), s2 = el('paths-scroll2');
        if (s1 && s2) {
            let lock = false;
            [[s1, s2], [s2, s1]].forEach(function (pair) {
                pair[0].addEventListener('scroll', function () { if (lock) return; lock = true; pair[1].scrollLeft = pair[0].scrollLeft; lock = false; });
            });
        }
        let rt = null;
        on_outside(window, 'resize', function () { if (gone()) return; clearTimeout(rt); rt = setTimeout(function () { if (paths_tab_active()) render_paths(); }, 150); });
        watch_width(s1, function () { if (paths_tab_active()) render_paths(); });
    }

    // Redraw when the pane itself changes width without a window resize:
    // Maximize, the sidebar collapsing, the map's splitter. Small changes are
    // ignored so a scrollbar appearing after a redraw cannot start a loop.
    function watch_width(node, redraw) {
        if (!node || !window.ResizeObserver) return;
        let last = node.clientWidth, t = null;
        const ro = new ResizeObserver(function (entries) {
            const w = entries[0].contentRect.width;
            if (Math.abs(w - last) < 24) return;
            last = w;
            clearTimeout(t); t = setTimeout(redraw, 120);
        });
        ro.observe(node);
        cleanups.push(function () { ro.disconnect(); });
    }

    // ====================================================================
    //  Timeline view - the same traces laid out by time
    // ====================================================================
    //
    // Topology and Paths say which routes were taken and how much latency each
    // hop adds; neither says when. This view keeps time as the only axis: one
    // column per traceroute (binned when there are more than fit), and three
    // bands sharing the axis. A barcode across the top shows which route each
    // trace took, so a change of route, and how long it held, is a change of
    // colour. A hop-by-time heatmap below it shows latency at every hop, by
    // default as the excess over that hop's minimum in the period, so a hop
    // that started queueing at 14:00 turns colour at 14:00 in its row. A line
    // underneath tracks the round-trip time to the last responding hop.

    let tline_dirty = true;
    const tline_state = { colour: 'excess', rows: 'all', sel: null, selRow: null };
    const TL_ROUTE_COLORS     = ['#a78bfa', '#f472b6', '#fb923c', '#60a5fa', '#34d399', '#e879f9', '#2dd4bf', '#f87171'];
    const TL_ROUTE_COLORS_CBF = ['#785EF0', '#FE6100', '#FFB000', '#648FFF', '#DC267F', '#9AD0FF', '#FFD480', '#7FD8A5'];

    function tline_route_color(idx, cbf) {
        if (idx === 0) return 'var(--c-accent)';
        const pal = cbf ? TL_ROUTE_COLORS_CBF : TL_ROUTE_COLORS;
        return idx - 1 < pal.length ? pal[idx - 1] : 'var(--c-text-3)';
    }

    // tr_data + the Paths model -> samples in time order, with the route index
    // of each and the per-(hop, host) minimum RTT of the period.
    function build_tline_model(tr_data, M, simple) {
        const routeIdx = Object.create(null);
        M.routes.forEach(function (r) { routeIdx[r.hosts.join(' ')] = r.idx; });
        const samples = tr_data.map(function (tr) {
            const hops = [], seen = {};
            for (const h of trace_hops(tr, simple)) {       // first hop per TTL wins (esmond may carry several queries)
                if (seen[h.ttl]) continue; seen[h.ttl] = true;
                hops.push({ ttl: h.ttl, host: h.hostname || h.ip || (h.ttl + '*'), rtt: (typeof h.rtt === 'number' && isFinite(h.rtt)) ? h.rtt : null });
            }
            hops.sort(function (a, b) { return a.ttl - b.ttl; });
            const at = {}; hops.forEach(function (h) { at[h.ttl] = h; });
            let prev = 0;
            hops.forEach(function (h) { if (h.rtt !== null) { h.add = Math.max(0, h.rtt - prev); prev = h.rtt; } else h.add = null; });
            let end = null;
            for (let i = hops.length - 1; i >= 0; i--) if (hops[i].rtt !== null) { end = hops[i].rtt; break; }
            const last = hops.length ? hops[hops.length - 1].host : null;
            const key = hops.map(function (h) { return h.host; }).join(' ');
            return { ts: tr.ts, w: tr.w || 1, hops: hops, at: at, route: routeIdx[key] !== undefined ? routeIdx[key] : 0, end: end, reached: !!(last && is_dest[last]),
                     dest: tr.dest || ((last && is_dest[last]) ? last : null) };   // the peer, even when the trace fell short of it
        }).sort(function (a, b) { return a.ts - b.ts; });
        const floor = {};
        samples.forEach(function (s) { s.hops.forEach(function (h) {
            if (h.rtt === null) return;
            const k = h.ttl + '|' + h.host;
            floor[k] = floor[k] === undefined ? h.rtt : Math.min(floor[k], h.rtt);
        }); });
        samples.forEach(function (s) { s.hops.forEach(function (h) { h.excess = h.rtt === null ? null : h.rtt - floor[h.ttl + '|' + h.host]; }); });
        // reference host per hop: the dominant route's, else the most frequent
        const ref = [null];
        for (let t = 1; t <= M.maxttl; t++) {
            const dom = M.routes[0] && M.routes[0].hosts[t - 1];
            if (dom) { ref.push(dom); continue; }
            const cnt = Object.create(null); let best = null;
            samples.forEach(function (s) { const h = s.at[t]; if (!h) return; cnt[h.host] = (cnt[h.host] || 0) + 1; if (best === null || cnt[h.host] > cnt[best]) best = h.host; });
            ref.push(best);
        }
        return { samples: samples, ref: ref, maxttl: M.maxttl, routes: M.routes };
    }

    // Group samples into columns: one per sample while they fit at 3 px, else
    // uniform time bins. Every column knows its start time, so an axis tick can
    // be placed inside the column that contains it.
    function tline_columns(samples, maxCols) {
        const n = samples.length;
        if (!n) return [];
        const cols = [];
        if (n <= maxCols) {
            samples.forEach(function (s) { cols.push({ t0: s.ts, samples: [s] }); });
            const gaps = []; for (let i = 1; i < n; i++) gaps.push(samples[i].ts - samples[i - 1].ts);
            gaps.sort(function (a, b) { return a - b; });
            const step = gaps.length ? gaps[gaps.length >> 1] : 600;
            cols.forEach(function (c, i) { c.t1 = i + 1 < n ? cols[i + 1].t0 : c.t0 + step; });
            cols.binned = false;
            return cols;
        }
        const t0 = samples[0].ts, t1 = samples[n - 1].ts, dur = Math.max(1, t1 - t0);
        const bins = Math.max(1, maxCols), bd = dur / bins * (1 + 1e-9);
        const arr = []; for (let i = 0; i < bins; i++) arr.push({ t0: t0 + i * bd, t1: t0 + (i + 1) * bd, samples: [] });
        samples.forEach(function (s) { arr[Math.min(bins - 1, Math.floor((s.ts - t0) / bd))].samples.push(s); });
        arr.forEach(function (c) { if (c.samples.length) cols.push(c); });
        cols.binned = true; cols.binDur = bd;
        return cols;
    }

    const tline_fmt_time = function (ts, withDate) {
        const d = new Date(ts * 1000);
        const hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        return withDate ? hm + P_DOT + d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] : hm;
    };
    const tline_count = function (ss) { let n = 0; for (const s of ss) n += s.w; return n; };
    // a grouped answer has nothing finer than its bins to show
    const tline_max_cols = function (cols, span) { return in_slice.grouped ? Math.max(1, Math.min(cols, Math.ceil(span / in_slice.grouped.bin))) : cols; };
    const tline_median = function (a) { const b = a.slice().sort(function (x, y) { return x - y; }); const m = b.length >> 1; return b.length ? (b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2) : null; };

    const tline_fmt_dur = function (sec) {
        if (sec < 90) return Math.round(sec) + ' s';
        if (sec < 5400) return Math.round(sec / 60) + ' min';
        if (sec < 172800) return (sec / 3600).toFixed(sec / 3600 >= 10 ? 0 : 1) + ' h';
        return (sec / 86400).toFixed(1) + ' d';
    };

    // Column geometry shared by the two timeline layouts.
    function tline_x(cols, x0, cw, plotW) {
        const xAt = function (i) { return x0 + i * cw; };
        const xOfTime = function (ts) {
            if (ts <= cols[0].t0) return x0;
            for (let i = 0; i < cols.length; i++) { const c = cols[i]; if (ts < c.t1) return xAt(i) + cw * Math.max(0, (ts - c.t0) / Math.max(1, c.t1 - c.t0)); }
            return x0 + plotW;
        };
        return { xAt: xAt, xOfTime: xOfTime };
    }

    // Time axis shared by the two layouts: ticks about 72 px apart, the date
    // where it changes, and the period's ends written above the chart.
    function tline_axis_svg(cols, X, x0, plotW, yTop, yAxis) {
        let out = '<line class="tp-axis" x1="' + x0 + '" x2="' + (x0 + plotW) + '" y1="' + yAxis + '" y2="' + yAxis + '"></line>';
        const tStart = cols[0].t0, tEnd = cols[cols.length - 1].t1, dur = Math.max(60, tEnd - tStart);
        const steps = [300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800];
        let step = steps[steps.length - 1];
        for (const st of steps) { if (st / dur * plotW >= 72) { step = st; break; } }
        const off = new Date(tStart * 1000).getTimezoneOffset() * 60;
        let lastDay = null;
        for (let tk = Math.ceil((tStart - off) / step) * step + off; tk <= tEnd; tk += step) {
            const x = X.xOfTime(tk);
            const day = new Date(tk * 1000).getDate();
            const withDate = lastDay !== null && day !== lastDay; lastDay = day;
            out += '<line class="tp-grid" x1="' + x + '" x2="' + x + '" y1="' + yTop + '" y2="' + yAxis + '"></line>' +
                   '<line class="tp-axis" x1="' + x + '" x2="' + x + '" y1="' + yAxis + '" y2="' + (yAxis + 4) + '"></line>' +
                   '<text class="tp-tick" x="' + x + '" y="' + (yAxis + 16) + '" text-anchor="middle">' + tline_fmt_time(tk, withDate || step >= 86400) + '</text>';
        }
        out += '<text class="tp-tick" x="' + x0 + '" y="' + 14 + '">' + tline_fmt_time(tStart, true) + '</text>' +
               '<text class="tp-tick" x="' + (x0 + plotW) + '" y="' + 14 + '" text-anchor="end">' + tline_fmt_time(tEnd, true) + '</text>';
        return out;
    }

    // Legend and control labels follow the layout and the colour mode.
    function tline_chrome() {
        const sw = function (cls) { return '<i class="tp-sw ' + cls + '"></i>'; };
        const bins = '<span class="tp-lg">' + sw('tp-lo') + '&lt; 1 ms</span><span class="tp-lg">' + sw('tp-mid') + '1 &ndash; 10 ms</span><span class="tp-lg">' + sw('tp-hi') + '&gt; 10 ms</span>';
        let legend;
        if (multi && tline_state.colour === 'adds') {
            legend = '<span class="tp-lg">colour = which of the peer&rsquo;s routes was taken</span>' +
                     '<span class="tp-lg"><i class="tp-sw" style="background:var(--c-accent)"></i>its dominant route</span>' +
                     '<span class="tp-lg"><i class="tp-sw" style="background:' + TL_ROUTE_COLORS[0] + '"></i><i class="tp-sw" style="background:' + TL_ROUTE_COLORS[1] + '"></i>others, by share</span>' +
                     '<span class="tp-lg">' + sw('tl-sw-hatch') + 'several in this bin</span>';
        } else if (multi) {
            legend = '<span class="tp-lg">RTT to the peer above its minimum</span>' + bins +
                     '<span class="tp-lg">' + sw('tp-na') + 'not reached</span><span class="tp-lg">' + sw('tl-sw-hatch') + 'some did not reach</span>';
        } else {
            legend = '<span class="tp-lg">latency ' + (tline_state.colour === 'excess' ? 'above the hop&rsquo;s minimum' : 'added by the hop') + '</span>' + bins +
                     '<span class="tp-lg">' + sw('tp-na') + 'no reply</span><span class="tp-lg">' + sw('tl-sw-hatch') + 'other host than the reference</span>';
        }
        const lg = el('tline-legend'); if (lg) lg.innerHTML = legend;
        const set = function (sfx, text, title) { const b = el(sfx); if (b) { b.textContent = text; if (title) b.title = title; } };
        if (multi) {
            set('tline-excess', 'Latency', 'RTT to the peer above its minimum in this period');
            set('tline-adds', 'Route', 'Which of the peer’s routes was taken, hatched where a bin mixes several');
            set('tline-rows-label', 'Peers');
            set('tline-vary', 'Only changing', 'Only peers whose route changes or whose RTT moves by 1 ms or more');
            set('tline-h3', 'Peers over time');
            set('tline-desc', 'one row per peer, one column per time bin · colour = RTT to the peer above its minimum, or which of its routes was taken · lines = RTT to each peer, log scale');
        } else {
            set('tline-excess', 'Above min', 'How far the hop’s RTT is above its minimum in this period: shows when a hop got slower');
            set('tline-adds', 'Hop adds', 'RTT the hop adds over the previous responding hop, per traceroute');
            set('tline-rows-label', 'Hops');
            set('tline-vary', 'Only changing', 'Only hops where the host changes or the latency moves by 1 ms or more');
            set('tline-h3', 'Route and latency over time');
            set('tline-desc', 'one column per traceroute, binned when more than fit · top: which route was taken, see the key below · middle: latency at each hop, rows named after the reference route · bottom: round-trip time to the last responding hop');
        }
    }

    // The tree's timeline: one row per peer instead of per hop. A cell holds
    // the peer's traceroutes in that time bin, coloured by how far the
    // round-trip time to it is above its minimum in the period, or by which of
    // its routes was taken. The lines underneath are the RTT to every peer on
    // a log scale, so a 20 ms and a 300 ms peer share one chart.
    function render_tline_peers(svg, note, rlegend, cbf) {
        const M = build_paths_model(in_slice.tr_data, paths_state.simple);
        if (!M.routes.length) { svg.innerHTML = ''; rlegend.innerHTML = ''; note.textContent = 'No traceroutes in this period.'; tline_dirty = false; return; }
        const T = build_tline_model(in_slice.tr_data, M, paths_state.simple);
        const routeMode = tline_state.colour === 'adds';

        // ---- per peer: its traces, its routes ranked by share, its best RTT ----
        const byPeer = Object.create(null);
        T.samples.forEach(function (s) { if (!s.dest) return; (byPeer[s.dest] = byPeer[s.dest] || { samples: [], routes: {}, endMin: null }).samples.push(s); });
        const peers = to_list.filter(function (p) { return byPeer[p]; });
        Object.keys(byPeer).forEach(function (p) { if (peers.indexOf(p) < 0) peers.push(p); });
        peers.forEach(function (p) {
            const P = byPeer[p];
            P.samples.forEach(function (s) {
                P.routes[s.route] = (P.routes[s.route] || 0) + s.w;
                if (s.reached && s.end !== null && (P.endMin === null || s.end < P.endMin)) P.endMin = s.end;
            });
            P.rank = {};
            Object.keys(P.routes).sort(function (a, b) { return P.routes[b] - P.routes[a]; }).forEach(function (r, i) { P.rank[r] = i; });
            P.nroutes = Object.keys(P.routes).length;
        });
        if (!peers.length) { svg.innerHTML = ''; rlegend.innerHTML = ''; note.textContent = 'No traceroutes reached a named peer in this period.'; tline_dirty = false; return; }
        const rows = peers.filter(function (p) {
            if (tline_state.rows === 'all') return true;
            const P = byPeer[p];
            return P.nroutes > 1 || P.samples.some(function (s) { return !s.reached || s.end === null || (s.end - P.endMin) >= 1; });
        });

        // ---- geometry ----
        const scroller = el('tline-scroll');
        const W = Math.max(640, scroller.clientWidth - 18);
        let labelChars = 8;
        rows.forEach(function (p) { labelChars = Math.max(labelChars, p.length); });
        const L = Math.min(300, 40 + Math.min(labelChars, 36) * P_MONO_PX + 12), R = 18;
        const avail = W - L - R;
        // A bin should hold about one trace per peer: narrower bins leave most
        // cells empty, since every peer is traced only every few minutes.
        const gaps = [];
        peers.forEach(function (p) { const ss = byPeer[p].samples; for (let i = 1; i < ss.length; i++) gaps.push(ss[i].ts - ss[i - 1].ts); });
        gaps.sort(function (a, b) { return a - b; });
        const gapMed = gaps.length ? gaps[gaps.length >> 1] : 600;
        const span = T.samples.length ? Math.max(1, T.samples[T.samples.length - 1].ts - T.samples[0].ts) : 1;
        const cols = tline_columns(T.samples, tline_max_cols(Math.max(1, Math.min(Math.floor(avail / 3), Math.ceil(span / gapMed))), span));
        const cw = Math.max(3, Math.min(24, Math.floor(avail / Math.max(1, cols.length))));
        const x0 = L, plotW = cw * cols.length;
        const rowH = Math.max(12, Math.min(22, Math.floor(420 / Math.max(1, rows.length))));
        const yHeat = 30;
        const heatH = rowH * rows.length;
        const yRtt = yHeat + heatH + 26, rttH = 110;
        const yAxis = yRtt + rttH + 8;
        const H = yAxis + 30;
        const X = tline_x(cols, x0, cw, plotW), xAt = X.xAt;
        const cwDraw = cw >= 6 ? cw - 1 : cw;
        const colPeer = cols.map(function (c) { const m = Object.create(null); c.samples.forEach(function (s) { if (s.dest) (m[s.dest] = m[s.dest] || []).push(s); }); return m; });
        const hatch = function (x, y, w, h) { return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="url(#' + id + '-tl-hatch)"></rect>'; };

        let out = '<defs><pattern id="' + id + '-tl-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" class="tl-hatch"></line></pattern></defs>';

        // ---- rows ----
        const maxChars = Math.floor((L - 40 - 12) / P_MONO_PX);
        rows.forEach(function (p, ri) {
            const y = yHeat + ri * rowH;
            out += '<text class="tp-tick" x="30" y="' + (y + rowH / 2 + 3.5) + '" text-anchor="end">' + (ri + 1) + '</text>' +
                   '<text class="tl-host" x="40" y="' + (y + rowH / 2 + 3.5) + '">' + paths_esc(p.length > maxChars ? p.slice(0, maxChars - 1) + '…' : p) + '</text>';
        });
        const cell = [];                                       // [col][row] -> summary for the tooltip
        cols.forEach(function (c, k) {
            cell.push([]);
            rows.forEach(function (p, ri) {
                const ss = colPeer[k][p] || [];
                if (!ss.length) { cell[k].push(null); return; }
                const P = byPeer[p], y = yHeat + ri * rowH;
                const cnt = {}; let best = null;
                ss.forEach(function (s) { cnt[s.route] = (cnt[s.route] || 0) + s.w; if (best === null || cnt[s.route] > cnt[best]) best = s.route; });
                const mixed = Object.keys(cnt).length > 1;
                let worst = null, worstEnd = null, reached = 0;
                const ends = [];
                ss.forEach(function (s) {
                    if (!s.reached || s.end === null) return;
                    reached += s.w; ends.push(s.end);
                    const ex = s.end - P.endMin;
                    if (worst === null || ex > worst) { worst = ex; worstEnd = s.end; }
                });
                if (routeMode) {
                    out += '<rect class="tl-cell" x="' + xAt(k) + '" y="' + y + '" width="' + cwDraw + '" height="' + rowH + '" style="fill:' + tline_route_color(P.rank[best], cbf) + '"></rect>';
                    if (mixed) out += hatch(xAt(k), y, cwDraw, rowH);
                } else {
                    out += '<rect class="tl-cell ' + (worst === null ? 'na' : paths_bin(worst)) + '" x="' + xAt(k) + '" y="' + y + '" width="' + cwDraw + '" height="' + rowH + '"></rect>';
                    if (worst !== null && reached < tline_count(ss)) out += hatch(xAt(k), y, cwDraw, rowH);
                }
                cell[k].push({ n: tline_count(ss), route: best, local: P.rank[best], mixed: mixed, worst: worst, end: worstEnd, reached: reached,
                               med: tline_median(ends), lo: ends.length ? Math.min.apply(null, ends) : null, hi: ends.length ? Math.max.apply(null, ends) : null });
            });
        });
        rows.forEach(function (p, ri) { const y = yHeat + ri * rowH; out += '<line class="tl-rowline" x1="' + x0 + '" x2="' + (x0 + plotW) + '" y1="' + y + '" y2="' + y + '"></line>'; });

        // ---- RTT to every peer, log scale ----
        const vals = [];
        cols.forEach(function (c, k) { rows.forEach(function (p, ri) { const ce = cell[k][ri]; if (ce && ce.med !== null) vals.push(ce.med); }); });
        out += '<text class="tp-tick" x="' + (L - 10) + '" y="' + (yRtt - 9) + '" text-anchor="end">RTT to each peer</text>';
        if (vals.length) {
            const lo = Math.max(0.1, Math.min.apply(null, vals) / 1.4), hi = Math.max(lo * 10, Math.max.apply(null, vals) * 1.4);
            const vy = function (v) { return yRtt + rttH - (Math.log10(Math.max(lo, v)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)) * rttH; };
            [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].forEach(function (g) {
                if (g < lo || g > hi) return;
                out += '<line class="tp-grid" x1="' + x0 + '" x2="' + (x0 + plotW) + '" y1="' + vy(g) + '" y2="' + vy(g) + '"></line>' +
                       '<text class="tp-ylab" x="' + (L - 10) + '" y="' + (vy(g) + 3.5) + '" text-anchor="end">' + g + ' ms</text>';
            });
            rows.forEach(function (p, ri) {
                let line = '';
                cols.forEach(function (c, k) { const ce = cell[k][ri]; if (!ce || ce.med === null) return; line += (line ? 'L' : 'M') + (xAt(k) + cw / 2) + ',' + vy(ce.med) + ' '; });
                if (line) out += '<path class="tl-line" style="stroke:' + tline_route_color(ri, cbf) + '" d="' + line + '"></path>';
            });
        }

        out += tline_axis_svg(cols, X, x0, plotW, yHeat, yAxis);

        // ---- selection + hover overlay ----
        const sel = tline_state.sel;
        if (sel !== null && sel < cols.length) out += '<rect class="tl-sel" x="' + xAt(sel) + '" y="' + yHeat + '" width="' + cw + '" height="' + (yAxis - yHeat) + '"></rect>';
        out += '<line class="tp-xh" x1="0" x2="0" y1="' + yHeat + '" y2="' + yAxis + '"></line>';
        out += '<rect class="tl-hit" x="' + x0 + '" y="' + yHeat + '" width="' + plotW + '" height="' + (yAxis - yHeat) + '"></rect>';

        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('width', W); svg.setAttribute('height', H);
        svg.innerHTML = out;

        // ---- key of peers (line colours), note ----
        rlegend.innerHTML = rows.map(function (p, ri) {
            return '<span class="tp-lg"><i class="tp-sw" style="background:' + tline_route_color(ri, cbf) + '"></i>' + paths_esc(paths_short(p)) + ' <span class="tp-muted">' + byPeer[p].nroutes + (byPeer[p].nroutes === 1 ? ' route' : ' routes') + '</span></span>';
        }).join('');
        const selCell = (sel !== null && sel < cols.length && tline_state.selRow !== null && tline_state.selRow < rows.length) ? cell[sel][tline_state.selRow] : null;
        const selTxt = selCell
            ? P_DOT + 'route #' + (selCell.route + 1) + ' of ' + paths_short(rows[tline_state.selRow]) + ' isolated in Paths, click the cell again to clear'
            : P_DOT + 'click a cell to isolate that route in Paths';
        note.textContent = tline_count(T.samples) + ' traceroutes' + P_DOT + peers.length + ' peers' + P_DOT +
            (cols.binned ? cols.length + ' bins of ' + tline_fmt_dur(cols.binDur) : 'one column each') +
            (rows.length < peers.length ? P_DOT + rows.length + ' of ' + peers.length + ' peers shown' : '') + selTxt;

        // ---- interaction ----
        const hit = svg.querySelector('.tl-hit'), xh = svg.querySelector('.tp-xh');
        const colAt = function (e) {
            const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
            const q = pt.matrixTransform(svg.getScreenCTM().inverse());
            const k = Math.max(0, Math.min(cols.length - 1, Math.floor((q.x - x0) / cw)));
            const ri = (q.y >= yHeat && q.y < yHeat + heatH) ? Math.floor((q.y - yHeat) / rowH) : null;
            return { k: k, ri: ri };
        };
        hit.addEventListener('mousemove', function (e) {
            const p = colAt(e), c = cols[p.k];
            xh.style.display = 'block'; xh.setAttribute('x1', xAt(p.k) + cw / 2); xh.setAttribute('x2', xAt(p.k) + cw / 2);
            let html = '<div class="mono">' + (tline_count(c.samples) > 1 ? tline_fmt_time(c.t0, true) + P_DASH + tline_fmt_time(c.t1, false) + '<span class="k">' + P_DOT + tline_count(c.samples) + ' traceroutes</span>' : tline_fmt_time(c.t0, true)) + '</div>';
            if (p.ri !== null) {
                const peer = rows[p.ri], ce = cell[p.k][p.ri];
                html += '<div class="mono">' + paths_esc(peer) + '</div>';
                if (!ce) {
                    html += '<div class="k">no traceroute in this bin</div>';
                } else {
                    html += '<div><span class="k">route</span> <span class="mono">#' + (ce.route + 1) + '</span><span class="k">' + P_DOT + (ce.local === 0 ? 'its dominant route' : 'its route no. ' + (ce.local + 1)) + (ce.mixed ? P_DOT + 'several in this bin' : '') + '</span></div>';
                    html += '<div>' + (ce.med === null
                        ? '<span class="k">did not reach the peer</span>'
                        : '<span class="k">RTT</span> <span class="mono">' + paths_fmt(ce.med) + (ce.reached > 1 ? ' (' + paths_fmt(ce.lo) + P_DASH + paths_fmt(ce.hi) + ')' : '') + ' ms</span><span class="k">' + P_DOT + 'above its minimum</span> <span class="mono">+' + paths_fmt(ce.worst) + ' ms</span>' +
                          (ce.reached < ce.n ? '<span class="k">' + P_DOT + (ce.n - ce.reached) + ' of ' + ce.n + ' did not reach it</span>' : '')) + '</div>';
                }
            }
            tip_show_in('tline', e, html);
        });
        hit.addEventListener('mouseleave', function () { xh.style.display = 'none'; tip_hide_in('tline'); });
        hit.addEventListener('click', function (e) {
            const p = colAt(e);
            if (p.ri === null) return;
            // an empty bin takes the nearest traced one in the same row
            let k = null;
            for (let d = 0; d <= 3 && k === null; d++) { if (cell[p.k + d] && cell[p.k + d][p.ri]) k = p.k + d; else if (cell[p.k - d] && cell[p.k - d][p.ri]) k = p.k - d; }
            if (k === null) return;
            if (tline_state.sel === k && tline_state.selRow === p.ri) { tline_state.sel = null; tline_state.selRow = null; paths_state.sel = null; }
            else { tline_state.sel = k; tline_state.selRow = p.ri; paths_state.sel = cell[k][p.ri].route; }
            tip_hide_in('tline');
            render_tline();
        });
        tline_dirty = false;
    }

    function render_tline() {
        const pane = el('tline');
        if (!pane || !in_slice || !in_slice.tr_data) return;
        const svg = el('tline-svg'), note = el('tline-note'), rlegend = el('tline-routes');
        let cbf = false; try { cbf = localStorage.getItem('microdep-cbf') === '1'; } catch (_) { /* private mode */ }
        pane.classList.toggle('is-cbf', cbf);
        tline_chrome();
        if (multi) { render_tline_peers(svg, note, rlegend, cbf); return; }
        const M = build_paths_model(in_slice.tr_data, paths_state.simple);
        if (!M.routes.length) { svg.innerHTML = ''; rlegend.innerHTML = ''; note.textContent = 'No traceroutes in this period.'; tline_dirty = false; return; }
        const T = build_tline_model(in_slice.tr_data, M, paths_state.simple);
        const S = T.samples;
        const excessMode = tline_state.colour === 'excess';
        const valOf = function (h) { return excessMode ? h.excess : h.add; };

        // ---- rows: one per host of the reference route, in hop order ----
        // A host the reference route meets at several hops - the destination,
        // when routes differ in length, or a router that moves a hop when an
        // earlier one appears - gets ONE row, labelled with its hop range. A hop
        // of any trace goes to the row of its host when that host has one, else
        // to the row of the reference host at the same hop, hatched as "other".
        const allRows = [], rowByHost = Object.create(null), rowOfTtl = [];
        for (let t = 1; t <= T.maxttl; t++) {
            if (paths_state.simple && !T.ref[t]) continue;      // nobody answered there
            const h = T.ref[t] || (t + '?');
            if (rowByHost[h] === undefined) { rowByHost[h] = allRows.length; allRows.push({ host: h, tmin: t, tmax: t }); }
            else allRows[rowByHost[h]].tmax = t;
            rowOfTtl[t] = rowByHost[h];
        }
        const rank = function (h) { const v = valOf(h); return v === null ? Infinity : v; };
        // per trace: the hop each row shows - its own host's hop first, else the
        // worst of the alternates that landed there
        S.forEach(function (s) {
            const m = {};
            s.hops.forEach(function (h) {
                let ri = rowByHost[h.host], alt = false;
                if (ri === undefined) { ri = rowOfTtl[h.ttl]; alt = true; }
                if (ri === undefined) return;
                const cur = m[ri];
                if (!cur || (cur.alt && !alt) || (cur.alt && alt && rank(h) > rank(cur.h))) m[ri] = { h: h, alt: alt };
            });
            s.place = m;
        });
        const rows = [];
        allRows.forEach(function (r, ri) {
            let varies = false;
            if (tline_state.rows === 'vary') {
                for (const s of S) { const pl = s.place[ri]; if (!pl) continue; const v = valOf(pl.h); if (pl.alt || v === null || v >= 1) { varies = true; break; } }
            }
            if (tline_state.rows === 'all' || varies) rows.push(ri);
        });

        // ---- geometry ----
        const scroller = el('tline-scroll');
        const W = Math.max(640, scroller.clientWidth - 18);
        let labelChars = 8;
        allRows.forEach(function (r) { labelChars = Math.max(labelChars, r.host.length); });
        const numW = 48;                                       // hop number, or a range like 21–24
        const L = Math.min(310, numW + 8 + Math.min(labelChars, 36) * P_MONO_PX + 12), R = 18;
        const avail = W - L - R;
        const cols = tline_columns(S, tline_max_cols(Math.floor(avail / 3), S.length ? S[S.length - 1].ts - S[0].ts : 0));
        const cw = Math.max(3, Math.min(24, Math.floor(avail / Math.max(1, cols.length))));
        const x0 = L, plotW = cw * cols.length;
        const rowH = Math.max(9, Math.min(14, Math.floor(420 / Math.max(1, rows.length))));
        const yBar = 30, barH = 20;
        const yHeat = yBar + barH + 22;
        const heatH = rowH * rows.length;
        const yRtt = yHeat + heatH + 26, rttH = 84;
        const yAxis = yRtt + rttH + 8;
        const H = yAxis + 30;
        const X = tline_x(cols, x0, cw, plotW), xAt = X.xAt;

        let out = '<defs><pattern id="' + id + '-tl-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" class="tl-hatch"></line></pattern></defs>';

        // ---- route barcode: runs of the same route merge into one block ----
        out += '<text class="tp-tick" x="' + (L - 10) + '" y="' + (yBar + barH / 2 + 3.5) + '" text-anchor="end">route</text>';
        const colRoute = cols.map(function (c) {
            const cnt = {}; let best = null;
            c.samples.forEach(function (s) { cnt[s.route] = (cnt[s.route] || 0) + s.w; if (best === null || cnt[s.route] > cnt[best]) best = s.route; });
            return { r: best, mixed: Object.keys(cnt).length > 1 };
        });
        let i = 0;
        while (i < cols.length) {
            let j = i; while (j + 1 < cols.length && colRoute[j + 1].r === colRoute[i].r) j++;
            const w = (j - i + 1) * cw;
            out += '<rect class="tl-route" x="' + xAt(i) + '" y="' + yBar + '" width="' + w + '" height="' + barH + '" rx="2" style="fill:' + tline_route_color(colRoute[i].r, cbf) + '"></rect>';
            if (w >= 22) out += '<text class="tl-route-lbl" x="' + (xAt(i) + w / 2) + '" y="' + (yBar + barH / 2 + 3.5) + '" text-anchor="middle">#' + (colRoute[i].r + 1) + '</text>';
            i = j + 1;
        }
        colRoute.forEach(function (cr, k) { if (cr.mixed) out += '<rect x="' + xAt(k) + '" y="' + yBar + '" width="' + cw + '" height="' + barH + '" fill="url(#' + id + '-tl-hatch)"></rect>'; });

        // ---- heatmap ----
        const maxChars = Math.floor((L - numW - 8 - 12) / P_MONO_PX);
        rows.forEach(function (ridx, ri) {
            const r = allRows[ridx], y = yHeat + ri * rowH;
            const hops = r.tmin === r.tmax ? String(r.tmin) : r.tmin + '–' + r.tmax;
            out += '<text class="tp-tick" x="' + numW + '" y="' + (y + rowH / 2 + 3.5) + '" text-anchor="end">' + hops + '</text>' +
                   '<text class="tl-host" x="' + (numW + 8) + '" y="' + (y + rowH / 2 + 3.5) + '">' + paths_esc(r.host.length > maxChars ? r.host.slice(0, maxChars - 1) + '…' : r.host) + '</text>';
        });
        const cwDraw = cw >= 6 ? cw - 1 : cw;                  // a hairline between columns when there is room
        const cell = [];                                       // [col][row] -> summary for the tooltip
        cols.forEach(function (c, k) {
            cell.push([]);
            rows.forEach(function (ridx, ri) {
                let worst = null, worstRtt = null, worstTtl = null, n = 0, alt = 0, hostCnt = Object.create(null), host = null, star = 0;
                c.samples.forEach(function (s) {
                    const pl = s.place[ridx]; if (!pl) return;
                    const h = pl.h;
                    n += s.w;
                    hostCnt[h.host] = (hostCnt[h.host] || 0) + s.w; if (host === null || hostCnt[h.host] > hostCnt[host]) host = h.host;
                    if (pl.alt) alt += s.w;
                    const v = valOf(h);
                    if (v === null) { star += s.w; if (worstTtl === null) worstTtl = h.ttl; return; }
                    if (worst === null || v > worst) { worst = v; worstRtt = h.rtt; worstTtl = h.ttl; }
                });
                if (!n) { cell[k].push(null); return; }
                const bin = worst === null ? 'na' : paths_bin(worst);
                const y = yHeat + ri * rowH;
                out += '<rect class="tl-cell ' + bin + '" x="' + xAt(k) + '" y="' + y + '" width="' + cwDraw + '" height="' + rowH + '"></rect>';
                if (alt) out += '<rect x="' + xAt(k) + '" y="' + y + '" width="' + cwDraw + '" height="' + rowH + '" fill="url(#' + id + '-tl-hatch)"></rect>';
                cell[k].push({ n: n, host: host, alt: alt, worst: worst, rtt: worstRtt, ttl: worstTtl, star: star });
            });
        });
        rows.forEach(function (t, ri) { const y = yHeat + ri * rowH; out += '<line class="tl-rowline" x1="' + x0 + '" x2="' + (x0 + plotW) + '" y1="' + y + '" y2="' + y + '"></line>'; });

        // ---- round-trip time to the end ----
        const colEnd = cols.map(function (c) {
            const v = c.samples.map(function (s) { return s.end; }).filter(function (x) { return x !== null; });
            const reached = tline_count(c.samples.filter(function (s) { return s.reached; }));
            return v.length ? { med: tline_median(v), lo: Math.min.apply(null, v), hi: Math.max.apply(null, v), n: v.length, reached: reached, of: tline_count(c.samples) } : null;
        });
        const vals = []; colEnd.forEach(function (e) { if (e) vals.push(e.lo, e.hi); });
        out += '<text class="tp-tick" x="' + (L - 10) + '" y="' + (yRtt - 9) + '" text-anchor="end">RTT to end</text>';
        if (vals.length) {
            let lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
            const span = Math.max(1, hi - lo); lo = Math.max(0, lo - span * 0.15); hi = hi + span * 0.15;
            const vy = function (v) { return yRtt + rttH - (v - lo) / (hi - lo) * rttH; };
            [lo, (lo + hi) / 2, hi].forEach(function (g) {
                out += '<line class="tp-grid" x1="' + x0 + '" x2="' + (x0 + plotW) + '" y1="' + vy(g) + '" y2="' + vy(g) + '"></line>' +
                       '<text class="tp-ylab" x="' + (L - 10) + '" y="' + (vy(g) + 3.5) + '" text-anchor="end">' + (g >= 100 ? Math.round(g) : g.toFixed(1)) + ' ms</text>';
            });
            let band = '', bandBot = [], line = '';
            colEnd.forEach(function (e, k) {
                if (!e) { return; }
                const cx = xAt(k) + cw / 2;
                band += (band ? 'L' : 'M') + cx + ',' + vy(e.hi) + ' '; bandBot.push(cx + ',' + vy(e.lo));
                line += (line ? 'L' : 'M') + cx + ',' + vy(e.med) + ' ';
            });
            if (cols.binned && band) out += '<path class="tp-band" d="' + band + ' L' + bandBot.reverse().join(' L') + ' Z"></path>';
            out += '<path class="tl-line" d="' + line + '"></path>';
            if (cw >= 5) colEnd.forEach(function (e, k) { if (!e) return; out += '<circle class="tl-pt' + (e.reached < e.of ? ' miss' : '') + '" cx="' + (xAt(k) + cw / 2) + '" cy="' + vy(e.med) + '" r="' + (cw >= 8 ? 2.5 : 1.8) + '"></circle>'; });
        }

        out += tline_axis_svg(cols, X, x0, plotW, yBar, yAxis);

        // ---- selection + hover overlay ----
        if (tline_state.sel !== null && tline_state.sel < cols.length) out += '<rect class="tl-sel" x="' + xAt(tline_state.sel) + '" y="' + yBar + '" width="' + cw + '" height="' + (yAxis - yBar) + '"></rect>';
        out += '<line class="tp-xh" x1="0" x2="0" y1="' + yBar + '" y2="' + yAxis + '"></line>';
        out += '<rect class="tl-hit" x="' + x0 + '" y="' + yBar + '" width="' + plotW + '" height="' + (yAxis - yBar) + '"></rect>';

        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('width', W); svg.setAttribute('height', H);
        svg.innerHTML = out;

        // ---- legend of routes, note ----
        const shown = M.routes.slice(0, 6);
        rlegend.innerHTML = shown.map(function (r) {
            return '<span class="tp-lg"><i class="tp-sw" style="background:' + tline_route_color(r.idx, cbf) + '"></i>#' + (r.idx + 1) + ' <span class="tp-muted">' + Math.round(r.n / M.traces * 100) + '%</span></span>';
        }).join('') + (M.routes.length > shown.length ? '<span class="tp-lg"><i class="tp-sw" style="background:var(--c-text-3)"></i>others</span>' : '');
        const selTxt = tline_state.sel !== null && tline_state.sel < cols.length
            ? P_DOT + 'route #' + (colRoute[tline_state.sel].r + 1) + ' isolated in Paths, click the column again to clear'
            : P_DOT + 'click a column to isolate its route in Paths';
        note.textContent = tline_count(S) + ' traceroutes' + P_DOT + (cols.binned ? cols.length + ' bins of ' + tline_fmt_dur(cols.binDur) : 'one column each') +
            P_DOT + T.maxttl + ' hops on ' + allRows.length + ' hosts' + (rows.length < allRows.length ? P_DOT + rows.length + ' of ' + allRows.length + ' shown' : '') + selTxt;

        // ---- interaction ----
        const hit = svg.querySelector('.tl-hit'), xh = svg.querySelector('.tp-xh');
        const colAt = function (e) {
            const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
            const q = pt.matrixTransform(svg.getScreenCTM().inverse());
            const k = Math.max(0, Math.min(cols.length - 1, Math.floor((q.x - x0) / cw)));
            const ri = (q.y >= yHeat && q.y < yHeat + heatH) ? Math.floor((q.y - yHeat) / rowH) : null;
            return { k: k, ri: ri };
        };
        hit.addEventListener('mousemove', function (e) {
            const p = colAt(e), c = cols[p.k], cr = colRoute[p.k], en = colEnd[p.k];
            xh.style.display = 'block'; xh.setAttribute('x1', xAt(p.k) + cw / 2); xh.setAttribute('x2', xAt(p.k) + cw / 2);
            let html = '<div class="mono">' + (tline_count(c.samples) > 1 ? tline_fmt_time(c.t0, true) + P_DASH + tline_fmt_time(c.t1, false) + '<span class="k">' + P_DOT + tline_count(c.samples) + ' traceroutes</span>' : tline_fmt_time(c.t0, true)) + '</div>';
            html += '<div><span class="k">route</span> <span class="mono">#' + (cr.r + 1) + '</span>' + (cr.mixed ? '<span class="k">' + P_DOT + 'mixed in this bin</span>' : '') +
                    (en ? '<span class="k">' + P_DOT + 'RTT to end</span> <span class="mono">' + paths_fmt(en.med) + (en.n > 1 ? ' (' + paths_fmt(en.lo) + P_DASH + paths_fmt(en.hi) + ')' : '') + ' ms</span>' : '') +
                    (en && en.reached < en.of ? '<span class="k">' + P_DOT + (en.of - en.reached) + ' did not reach the destination</span>' : '') + '</div>';
            if (p.ri !== null && cell[p.k][p.ri]) {
                const ce = cell[p.k][p.ri];
                html += '<div><span class="k">hop</span> <span class="mono">' + ce.ttl + '</span><span class="k">' + P_DOT + '</span><span class="mono">' + paths_esc(ce.host) + '</span>' +
                        (ce.alt ? '<span class="k">' + P_DOT + (ce.n > 1 ? ce.alt + ' of ' + ce.n + ' ' : '') + 'not the reference host</span>' : '') + '</div>';
                html += '<div>' + (ce.worst === null
                    ? '<span class="k">no reply</span>'
                    : '<span class="k">RTT</span> <span class="mono">' + paths_fmt(ce.rtt) + ' ms</span><span class="k">' + P_DOT + (excessMode ? 'above its minimum' : 'added by the hop') + '</span> <span class="mono">+' + paths_fmt(ce.worst) + ' ms</span>' + (ce.n > 1 ? '<span class="k">' + P_DOT + 'worst of ' + ce.n + '</span>' : '')) +
                    (ce.star && ce.worst !== null ? '<span class="k">' + P_DOT + ce.star + ' no reply</span>' : '') + '</div>';
            }
            tip_show_in('tline', e, html);
        });
        hit.addEventListener('mouseleave', function () { xh.style.display = 'none'; tip_hide_in('tline'); });
        hit.addEventListener('click', function (e) {
            const p = colAt(e);
            if (tline_state.sel === p.k) { tline_state.sel = null; paths_state.sel = null; }
            else { tline_state.sel = p.k; paths_state.sel = colRoute[p.k].r; }
            tline_state.selRow = null;
            tip_hide_in('tline');
            render_tline();
        });
        tline_dirty = false;
    }


    function tline_tab_active() {
        const p = el('tline');
        return !!(p && p.getAttribute('aria-hidden') !== 'true' && p.offsetParent !== null);
    }

    function bind_tline_controls() {
        const press = function (on, off) { on.setAttribute('aria-pressed', 'true'); off.setAttribute('aria-pressed', 'false'); };
        const exBtn = el('tline-excess'), adBtn = el('tline-adds');
        if (exBtn && adBtn) {
            exBtn.addEventListener('click', function () { tline_state.colour = 'excess'; press(exBtn, adBtn); render_tline(); });
            adBtn.addEventListener('click', function () { tline_state.colour = 'adds'; press(adBtn, exBtn); render_tline(); });
        }
        const allBtn = el('tline-all'), varyBtn = el('tline-vary');
        if (allBtn && varyBtn) {
            allBtn.addEventListener('click', function () { tline_state.rows = 'all'; press(allBtn, varyBtn); render_tline(); });
            varyBtn.addEventListener('click', function () { tline_state.rows = 'vary'; press(varyBtn, allBtn); render_tline(); });
        }
        bind_simple_pair('tline', function () { if (tline_tab_active()) render_tline(); });
        let rt = null;
        on_outside(window, 'resize', function () { if (gone()) return; clearTimeout(rt); rt = setTimeout(function () { if (tline_tab_active()) render_tline(); }, 150); });
        watch_width(el('tline-scroll'), function () { if (tline_tab_active()) render_tline(); });
    }


    // Min-RTT spring lengths in the topology layout (#148): on unless the
    // user switched them off, remembered across reloads.
    let rtt_lengths = true;
    try { rtt_lengths = localStorage.getItem('microdep-tracetree-rttlen') !== '0'; } catch (_) { /* private mode */ }

    // "Show names" in Traceroute variants (#332): hop names instead of addresses
    let show_names = false;
    try { show_names = localStorage.getItem('microdep-tracetree-names') === '1'; } catch (_) { /* private mode */ }
    let variant_names = {};   // address -> name, as the archive gives it
    let variants_unfit = false;   // variant boxes not yet sized to their tables

    // How the topology is laid out. "layered" puts every node in the row of
    // its hop, top down, with no physics: the path reads as the chain it
    // is, the drawing is the same every time, and the nodes can still be
    // dragged. "free" is the force layout, which finds its own shape and
    // tangles a long path. Remembered across reloads.
    let topo_layout = 'layered';
    try { topo_layout = localStorage.getItem('microdep-tracetree-topo') === 'free' ? 'free' : 'layered'; } catch (_) { /* private mode */ }
    let last_plot = null;                  // what the topology shows, for a re-plot on a layout switch
    let topo_simple = false;               // true while it shows the simple view

    // ── Node shading: how often a node was seen ───────────────────────
    // Deliberately neutral. Colour now carries meaning on the LINKS (minimum
    // RTT, traffic-light), so the nodes must not compete for it - they encode
    // observation frequency, which has no good/bad direction (issue #148).
    const node_colors = [
        "#eceff3",
        "#d6dbe2",
        "#b9c1cc",
        "#98a3b2",
        "#778396",
        "#5a6a80"
    ];

    // ── Link colouring: minimum RTT, traffic-light ────────────────────
    // Same palettes the map uses, so the two views read alike, and the same
    // colour-blind-safe switch drives both.
    const link_colors     = ["#80e982", "#80a982", "#e2e404", "#e2a404", "#d98182", "#a98182"];
    const link_colors_cbf = ["#92B5FF", "#648FFF", "#FFD480", "#FFB000", "#FF7AB6", "#DC267F"];
    const link_color_unknown = "#7e8794";

    function link_palette() {
        let cbf = false;
        try { cbf = localStorage.getItem('microdep-cbf') === '1'; } catch (_) { /* private mode */ }
        return cbf ? link_colors_cbf : link_colors;
    }

    // Marker colours for the two ends of the path.
    function end_colors() {
        let cbf = false;
        try { cbf = localStorage.getItem('microdep-cbf') === '1'; } catch (_) {}
        return cbf
            ? { source: '#648FFF', destination: '#FFB000', error: '#DC267F' }
            : { source: '#20C020', destination: '#e2a404', error: '#d02020' };
    }

    // ====================================================================
    //  Stats class  (statistical accumulator)
    // ====================================================================

    function Stats() {
        this.values = [];
        this.sum = 0;
        this.n = 0;
        this.sumsq = 0;
        this.add = function (value) {
            this.values.push(value);
            this.sum += value;
            this.sumsq += value * value;
            this.n++;
        };
        this.avg = function () {
            return this.n > 0 ? this.sum / this.n : 0;
        };
        this.median = function () {
            if (this.values.length === 0) return 0;
            let sorted = this.values.slice().sort((a, b) => a - b);
            let mid = Math.floor(sorted.length / 2);
            return sorted.length % 2 !== 0
                ? sorted[mid]
                : (sorted[mid - 1] + sorted[mid]) / 2;
        };
        this.sdv = function () {
            if (this.n > 1) {
                return Math.sqrt(Math.abs(
                    this.sumsq / this.n - Math.pow(this.sum / this.n, 2)));
            }
            return 0;
        };
        this.min = function () {
            return Math.min.apply(Math, this.values);
        };
        this.max = function () {
            return Math.max.apply(Math, this.values);
        };
    }

    // ====================================================================
    //  Utility helpers
    // ====================================================================

    function pad(num, size) {
        let s = num + "";
        while (s.length < size) s = "0" + s;
        return s;
    }

    // Help texts of the Hop stats columns (#344)
    const HOP_HELP = {
        hop: 'Hop number (TTL) on the path',
        router: 'Router name from the archive (its PTR record), else its address',
        avg: 'Average round-trip time to this router (ms)',
        min: 'Shortest round-trip time to this router (ms)',
        max: 'Longest round-trip time to this router (ms)',
        sdv: 'Standard deviation of the round-trip time (ms)',
        loss: 'Share of the traces that got no answer at this hop number',
        seen: 'Number of traces in which this router answered at this hop',
        address: 'Address that answered at this hop',
        start: 'First time this router answered at this hop (day hh:mm:ss)',
        end: 'Last time this router answered at this hop (day hh:mm:ss)',
        error: 'Error the router returned, if any'
    };

    // Per hop number: the share (%) of traces with no answer there, as text
    function hop_loss(tree) {
        const answered = {}, pct = {};
        for (const s of tree.stats) answered[s.hop] = (answered[s.hop] || 0) + s.seen;
        tree.loss.forEach(function (_, h) { answered[h] = answered[h] || 0; });   // hops where nothing answered
        for (const h in answered) {
            const lost = tree.loss[h] || 0;
            pct[h] = lost ? (100 * lost / (lost + answered[h])).toFixed(1) : '0';
        }
        return pct;
    }

    // A popup row with its help text: one value, or [small label, value] pairs side by side, label above (values from the archive)
    function popup_row(label, help, parts) {
        const cell = parts.length === 1 ? escapeHtml(parts[0][1]) : parts.map(function (p) {
            return '<span class="tt-part"><span class="tt-sub">' + (p[0] || '&nbsp;') + '</span>' + escapeHtml(p[1]) + '</span>';
        }).join(' ');
        return '<tr title="' + escapeHtml(help) + '"><th>' + label + '</th><td>' + cell + '</td></tr>';
    }

    function txtf(label, val, decimals) {
        while (label.length < 10) { label += ' '; }
        let valtxt;
        if (typeof val === 'number')
            valtxt = val.toFixed(decimals);
        else
            valtxt = val;
        return label + "\t" + valtxt + "\n";
    }

    function find_node(nodes, adr) {
        for (let i = 0; i < nodes.length; i++) {
            if (nodes[i].id === adr) return i;
        }
        return null;
    }

    function find_pos(stats, adr) {
        for (let i = 0; i < stats.length; i++) {
            if (stats[i].id === adr)
                return { lat: stats[i].latitude, lon: stats[i].longitude };
        }
        return null;
    }

    function prefiks(adr) {
        let dot3 = adr.lastIndexOf(".");
        return adr.substr(0, dot3);
    }

    function readable_range(secs) {
        if (secs < 60)          return secs.toFixed(0) + 's';
        if (secs < 3600)        return (secs / 60).toFixed(2) + 'm';
        if (secs < 86400)       return (secs / 3600).toFixed(2) + 'h';
        if (secs < 86400 * 7)   return (secs / 86400).toFixed(1) + 'd';
        return (secs / 86400 / 7).toFixed(1) + 'w';
    }

    // ── Scoped DOM helper ─────────────────────────────────────────────
    function el(suffix) {
        return document.getElementById(id + '-' + suffix);
    }

    // --- Cooperative chunking + progress readout -----------------------
    // Parsing and laying out a large trace set (>5k traceroutes) keeps the
    // main thread busy for minutes, so the page stops repainting and looks
    // frozen. The heavy loops below process CHUNK items, then yield to the
    // browser and report how far along they are (issue #130).
    const CHUNK = 250;
    // A message rather than setTimeout: browsers slow timers down on a page that is not in front (#315)
    function _yield() {
        return new Promise(function (resolve) {
            const c = new MessageChannel();
            c.port1.onmessage = function () { c.port1.close(); resolve(); };
            c.port2.postMessage(null);
        });
    }
    function show_awaiting(on) {
        const a = el('awaiting');
        if (a) a.style.display = on ? 'flex' : 'none';
    }
    function set_progress(pct, label) {
        const p = el('progress');
        if (p) p.textContent = (label || '') + (pct === null || pct === undefined ? '' : ' ' + pct + '%');
        const fill = el('progressfill');
        if (fill) {
            // No percentage yet (or done): show an empty bar rather than a stale one.
            fill.style.width = (pct === null || pct === undefined ? 0 : Math.max(0, Math.min(100, pct))) + '%';
        }
    }

    // ====================================================================
    //  Colour limits / legend
    // ====================================================================


    // Colour each link by how much minimum RTT it adds - the difference between
    // the minimum RTT seen at its two ends. That is the part of the path length
    // this hop is responsible for, which is what makes a traffic-light reading
    // meaningful: green for a short hop, red for a long one.
    //
    // The scale is logarithmic on purpose. Hop lengths are roughly tri-modal -
    // sub-millisecond inside an access network, ~10 ms across a core, >100 ms on
    // a long-haul leg - so linear steps would put almost every hop in the first
    // bucket.

    // The sender and the destination are the two nodes a reader looks for first,
    // so give them a colour of their own rather than leaving them in the shading
    // that everything else uses (issue #148). A node that ended a trace short of
    // the destination keeps its error marking.
    function mark_path_ends(tree) {
        if (!tree || !tree.nodes) return;
        const ends = end_colors();
        const dests = Object.create(null);

        // The destinations are whatever the view was opened for (one, or every
        // peer of a host); fall back to the furthest hop when none of the names
        // appears among the nodes.
        for (const n of tree.nodes) {
            if (is_dest[n.id] || is_dest[n.label]) dests[n.id] = true;
        }
        if (!Object.keys(dests).length) {
            let far = null;
            for (const n of tree.nodes) {
                if (n.id === 'start') continue;
                if (!far || (n.hop || 0) > (far.hop || 0)) far = n;
            }
            if (far) dests[far.id] = true;
        }

        for (const n of tree.nodes) {
            if (n.id === 'start') {
                n.color = Object.assign({}, n.color, { background: ends.source, border: ends.source });
                label_ink(n, ends.source);
            } else if (dests[n.id]) {
                n.color = Object.assign({}, n.color, { background: ends.destination, border: ends.destination });
                label_ink(n, ends.destination);
            } else if (n.color && (n.color.border === 'AA1111' || n.ended_short)) {
                // (remembered: the marker is replaced by a colour here, and that
                // colour changes with the palette)
                n.ended_short = true;
                n.color = Object.assign({}, n.color, { border: ends.error });
            }
        }
    }

    function taint_edges_by_rtt(tree) {
        const palette = link_palette();
        if (!tree || !tree.edges || !tree.stats) return null;

        const min_rtt = Object.assign(Object.create(null), { start: 0 });          // the sender is the zero point
        for (const st of tree.stats) {
            if (st && typeof st.min === 'number' && isFinite(st.min)) min_rtt[st.address] = st.min;
        }

        const deltas = [];
        for (const e of tree.edges) {
            const a = min_rtt[e.from], b = min_rtt[e.to];
            e.rtt_delta = (typeof a === 'number' && typeof b === 'number' && isFinite(a) && isFinite(b))
                ? Math.max(0, b - a)
                : null;
            if (e.rtt_delta !== null) deltas.push(e.rtt_delta);
        }
        if (deltas.length === 0) return null;

        // Log steps between a sub-millisecond floor and the longest hop seen.
        const floor = 0.05;
        const top = Math.max.apply(null, deltas);
        const limits = [0];
        if (top > floor) {
            for (let i = 1; i < palette.length; i++) {
                limits.push(floor * Math.pow(top / floor, (i - 1) / (palette.length - 2)));
            }
        } else {
            for (let i = 1; i < palette.length; i++) limits.push(floor * i);
        }

        // Preferred spring length from the same value, on the same log scale:
        // a sub-millisecond hop asks for a short edge, a long-haul hop for a
        // long one, so the force layout pulls a site's routers together and
        // pushes the continents apart (#148). The springs only ask; node
        // repulsion and label size still have a say, hence "preferred".
        const lenLo = 60, lenHi = 320;
        const lgF = Math.log10(floor), lgT = Math.log10(Math.max(top, floor * 10));
        for (const e of tree.edges) {
            let col = link_color_unknown;
            if (e.rtt_delta !== null) {
                for (let i = limits.length - 1; i >= 0; i--) {
                    if (e.rtt_delta >= limits[i]) { col = palette[i]; break; }
                }
                e.rtt_len = Math.round(lenLo + (lenHi - lenLo) * Math.min(1, Math.max(0, (Math.log10(Math.max(e.rtt_delta, floor)) - lgF) / (lgT - lgF))));
            } else {
                e.rtt_len = null;
            }
            if (rtt_lengths && e.rtt_len !== null) e.length = e.rtt_len; else delete e.length;
            // inherit:false is required - vis otherwise paints edges in the
            // colour of the node they leave, ignoring what we set here.
            e.color = { color: col, highlight: col, hover: col, inherit: false };
        }
        return { palette: palette, limits: limits };
    }

    // Switch the min-RTT spring lengths on or off on the graph on screen and
    // let the layout settle again.
    function apply_rtt_lengths() {
        if (!tree || !topology || !topology.edges) return;
        // Spring lengths mean nothing without springs: the layered layout runs
        // no physics, and switching it on there would scatter the rows it has
        // just placed. The preference is kept and takes effect in the free
        // layout.
        if (topo_layout === 'layered') return;
        const upd = [];
        topology.edges.forEach(function (e) {
            upd.push({ id: e.id, length: (rtt_lengths && e.rtt_len !== null && e.rtt_len !== undefined) ? e.rtt_len : undefined });
        });
        topology.edges.update(upd);
        try {
            tree.setOptions({ physics: { enabled: true, barnesHut: physics_forces() } });
            tree.once('stabilizationIterationsDone', function () { settle_layout(tree); });
            tree.stabilize(400);
        } catch (err) { console.log('apply_rtt_lengths: ' + err); }
    }

    function create_limits(nodes, colors) {
        let stats = new Stats();
        for (let node of nodes) {
            if (node.n !== undefined)
                stats.add(node.n);
        }
        let step = stats.max() / colors.length;
        let limits = [];
        let limit = 0;
        for (let i in colors) {
            limits.push(limit);
            limit += step;
        }
        return limits;
    }

    // A node's label sits inside it, so it has to follow the fill: the shading
    // that says how often a node was seen runs from near-white to a dark slate,
    // and black text on the dark end is hard to read (issue #176). Same
    // luminance rule as the heatmap cells use.
    function label_ink(node, background) {
        const ink = ink_on(background);
        if (!ink) return;
        node.font = Object.assign({}, node.font, { color: ink });
    }

    function taint_nodes(nodes, colors, limits) {
        for (let nix in nodes) {
            if (nodes[nix].n !== undefined) {
                for (let lim = limits.length - 1; lim >= 0; lim--) {
                    if (nodes[nix].n >= limits[lim]) {
                        // (a new object: the drawing may still hold the one from before)
                        nodes[nix].color = Object.assign({}, nodes[nix].color, { background: colors[lim] });
                        label_ink(nodes[nix], colors[lim]);
                        break;
                    }
                }
            }
        }
    }

    // The floating copy of the scale lives inside the graph container so that it
    // is also there in fullscreen (the sidebar is outside the fullscreened
    // element). vis.Network empties that container when it (re)initialises, and
    // the legend is built BEFORE the graph is drawn, so this has to be callable
    // again afterwards rather than done once.
    let _scale_markup = '';

    function attach_float_legend() {
        if (!_scale_markup) return;
        const gc = el('treetainer');
        if (!gc) return;
        let floating = el('legend-float');
        if (!floating) {
            floating = document.createElement('div');
            floating.id = id + '-legend-float';
            floating.className = 'tracetree-scale-float';
        }
        if (floating.parentElement !== gc) gc.appendChild(floating);
        floating.innerHTML = _scale_markup;
    }

    function create_legend(elem_suffix, colors, limits, caption) {
        // A colour scale, not a stack of coloured cells: the old rendering looked
        // like another row of buttons under the real ones. Gradient bar on the
        // left, tick values alongside, lowest at the bottom.
        const stops = colors.slice().reverse().join(', ');
        // One format for the whole scale: toPrecision(3) gave "0.00, 24.2, 121",
        // i.e. a different number of decimals per tick. Pick the decimals once,
        // from the largest value, and use them for every tick.
        const top = Math.max.apply(null, limits.map(Number).filter(function (v) { return isFinite(v); }));
        const dec = top >= 100 ? 0 : (top >= 10 ? 1 : 2);
        let ticks = '';
        for (let i = colors.length - 1; i >= 0; i--) {
            const v = Number(limits[i]);
            let t = v.toFixed(dec);
            if (v > 0 && Number(t) === 0) t = v.toPrecision(1);   // a small step of a log scale would read as 0
            ticks += '<span>' + t + '</span>';
        }
        // Values first, then the bar: the numbers read down the left edge and are
        // right-aligned against it, so the digits line up with their colours.
        const markup =
            '<div class="tracetree-scale" title="Node colour scale - round-trip time (ms)">' +
              '<div class="tracetree-scale-caption">' + (caption || 'RTT ms') + '</div>' +
              '<div class="tracetree-scale-body">' +
                '<div class="tracetree-scale-ticks">' + ticks + '</div>' +
                '<div class="tracetree-scale-bar" style="background:linear-gradient(to bottom, ' + stops + ')"></div>' +
              '</div>' +
            '</div>';
        const target = el(elem_suffix);
        if (target) target.innerHTML = markup;
        // The same scale, floating over the graph - that copy is the one seen in
        // fullscreen and in the maximized view, where the sidebar is gone.
        _scale_markup = markup;
        attach_float_legend();
    }

    // ====================================================================
    //  Slice management
    // ====================================================================

    function tr_slice(start, range) {
        let extract = [];
        let startms = start;
        let endms = startms + range;

        for (let slice of slices) {
            // a grouped slice holds one trace per route and bin: a part of it is fetched anew
            if (slice.tr_data && !slice.grouped && slice.start <= start
                && (slice.start + slice.range) >= endms) {
                for (let tr of slice.tr_data) {
                    if (tr.ts >= startms && (tr.ts <= endms || extract.length <= 0)) {
                        extract.push(tr);
                    }
                }
                return extract;
            }
        }
        return [];
    }

    function tr_slice_make(slice, slice_no, level) {
        let upslice = level === 'out';
        let sub_slice = level === 'in';
        let ca_start = slice.start;
        let new_range = slice.range;

        if (sub_slice) {
            new_range = compute_slice_size(slice.range);
            ca_start = slice.start + slice_no * new_range;
        } else if (upslice) {
            new_range = compute_mother_size(slice.range);
        } else if (level === 'same') {
            ca_start = slice.start + (slice_no - slice.slice_no) * new_range;
        }

        let now = new Date().getTime() / 1000;
        if ((ca_start + new_range) > now)
            ca_start = now - new_range;
        let start = Math.floor(ca_start / new_range) * new_range;

        let n_slice = { start: start, range: new_range, end: start + new_range, slice_no: 0 };

        if (sub_slice) {
            n_slice.mother = slice;
        } else if (upslice) {
            slice.mother = n_slice;
        } else {
            n_slice.mother = slice.mother;
        }

        n_slice.slice_count = compute_slice_count(n_slice.range);
        if (n_slice.mother === undefined) {
            current_slice = n_slice;
        }

        let extract = tr_slice(start, new_range);
        if (extract.length > 0) {
            n_slice.tr_data = extract;
            n_slice.slice_no = slice_no;
            tr_slice_show(n_slice);
        } else {
            fetch_and_plot_json(n_slice);
        }
        in_slice = n_slice;
        slices.push(n_slice);
    }

    // Shade the nodes, mark the two ends, colour the links and draw the scale,
    // all from the palette in use.
    function colour_tree(tree) {
        let limits = create_limits(tree.nodes, node_colors);
        taint_nodes(tree.nodes, node_colors, limits);
        mark_path_ends(tree);

        // The scale beside the graph describes the LINK colours now: node
        // shading only says how often a node was seen, which needs no key.
        const link_scale = taint_edges_by_rtt(tree);
        if (link_scale) {
            create_legend('legend', link_scale.palette, link_scale.limits, 'min RTT ms');
        } else {
            create_legend('legend', node_colors, limits, 'traces');
        }
    }

    // The palette switch of the map holds here as well (#148): what is on
    // screen is coloured anew. The graph keeps its nodes, their places and the
    // view it is in - only the colours change.
    function repaint_palette() {
        if (!in_slice || !in_slice.tree) return;
        colour_tree(in_slice.tree);
        if (tree) {
            const shown = topo_simple ? reduce_graph(in_slice.tree) : in_slice.tree;
            last_plot = { data: shown, divid: id + '-treetainer' };
            topology = { nodes: new vis.DataSet(shown.nodes), edges: new vis.DataSet(shown.edges) };
            update_tree_json(tree, topology);
            setTimeout(attach_float_legend, 0);
        }
        paths_dirty = true;
        if (paths_tab_active()) render_paths();
        tline_dirty = true;
        if (tline_tab_active()) render_tline();
    }

    async function tr_slice_show(slice) {
        if (slice.tr_data) {
            if (!slice.tree) {
                show_awaiting(true);
                slice.tree = await traceroute_sum(slice.tr_data);
            }
            set_progress(90, 'Drawing');
            await _yield();

            colour_tree(slice.tree);

            topo_simple = false;
            plot_tree_json(slice.tree, id + '-treetainer', false);
            paths_dirty = true;
            if (paths_tab_active()) render_paths();
            tline_dirty = true;
            if (tline_tab_active()) render_tline();
            report_stats(slice.tree);
            report_trace('diff', slice.tr_data);
            plot_stats_hops(slice.tree);
            in_slice = slice;
            show_time_info(slice);
            update_time = new Date().getTime();

            if (slice.range > 1)
                update_timeline_window(slice);
            set_progress(null, '');
            show_awaiting(false);
        } else {
            show_popup("Empty slice for slice " + slice.slice_no + ' starting ' + slice.start);
        }
    }

    function zoom_to_slice(slice, level) {
        if (slice) {
            in_slice = slice;
            current_slice = slice;
            tr_slice_show(slice);
            show_time_info(slice);
        } else {
            tr_slice_make(current_slice, 0, level);
        }
    }

    function go_to_slice(slice, level, delta) {
        if (slice) {
            let mom = slice;
            if (slice.mother !== undefined) {
                mom = slice.mother;
            }
            let sno = 0;
            if ('slice_no' in slice)
                sno = slice.slice_no + delta;
            tr_slice_make(slice, sno, level);
        }
    }

    function compute_slice_size(range) {
        for (let s of [10, 60, 600, 3600, 3600 * 24, 3600 * 24 * 7]) {
            let sc = range / s;
            if (sc > 3 && sc < 25)
                return s;
        }
        return Math.floor(range / 10);
    }

    function compute_slice_count(range) {
        let slice_count = 10;
        if ((range / 86400).toFixed(1) == 1)
            slice_count = 24;
        else if ((range / 3600).toFixed(1) == 1)
            slice_count = 6;
        else if ((range / 60).toFixed(1) == 1)
            slice_count = 6;
        return slice_count;
    }

    function compute_mother_size(sub_range) {
        let range = 10 * sub_range;
        if (Math.floor(sub_range / 86400) === 1)
            range = 7 * sub_range;
        else if (Math.floor(sub_range / 3600) === 1)
            range = 24 * sub_range;
        else if (Math.floor(sub_range / 60) === 1)
            range = 60 * sub_range;
        return range;
    }

    // ====================================================================
    //  Traceroute summarisation
    // ====================================================================

    async function traceroute_sum(tr_data) {
        // The hop-zero node stands for the traceroute sender, so label it with
        // that host (the one named in the viewer's title) instead of a generic
        // "Start" (issue #136). The id stays 'start' - it keys the edges.
        const start_label = params.from || from || 'Start';
        let nodes = [{ label: start_label, id: 'start', hop: 0, color: { background: '#20C020' } }];
        let node_ix = [];
        let edges = [];
        let stats = [];
        let stats_ix = [];
        let routers = [];
        let prouters = [];
        let loss = [];
        routers['start'] = 1;
        let start, range;

        let _seen = 0;
        for (let tr of tr_data) {
            if ((++_seen % CHUNK) === 0) {
                set_progress(40 + Math.round(50 * _seen / tr_data.length), 'Building topology');
                await _yield();
            }
            // Every trace begins at the sender, so hop one of EVERY trace has to
            // link back to the start node. Without this reset `routers` still
            // holds the previous trace's last hop, and the start node ends up
            // connected to the first trace's first hop only (issue #136).
            routers = [];
            routers['start'] = 1;

            const w = tr.w || 1;                       // the traces a grouped trace stands for (#315)
            let last_node = 0, all_hops = [];
            if (!start) start = tr.ts;
            range = tr.ts - start;

            for (let hop of tr.val) {
                hop.color = { background: "#4292c6" };
                all_hops.push(hop);
                if (hop.ip) {
                    last_node = all_hops.length - 1;
                }
            }
            let real_hops = all_hops.slice(0, last_node + 1);
            if (real_hops.length > 0 && real_hops[last_node].id !== destination) {
                real_hops[last_node].color.border = 'AA1111';
            }

            for (let hop of real_hops) {
                let pttl = 0;
                let hop_id = hop.ttl + '*';
                if (hop.ip) {
                    hop_id = hop.ip;
                }
                let label = hop_id;
                if (hop.hostname) {
                    label = hop.hostname;
                }

                if (hop.ttl !== pttl) {
                    prouters = routers;
                    routers = [];
                }
                tr_edges(prouters, hop_id, edges, w);

                if (!routers[hop_id]) { routers[hop_id] = 0; }
                routers[hop_id]++;

                if (!(hop_id in node_ix)) {
                    nodes.push({
                        "label": label,
                        "id": hop_id,
                        "n": 0,
                        "hop": hop.ttl
                    });
                    node_ix[hop_id] = nodes.length - 1;
                }
                nodes[node_ix[hop_id]].n += w;
                // Original had a bug referencing undefined `node` — use hop instead
                if ('color' in hop) {
                    nodes[node_ix[hop_id]].color = hop.color;
                }
                if (hop.ip) {
                    update_stats(hop_id, hop, tr.ts, stats, stats_ix, w);
                } else {
                    loss[hop.ttl] = (loss[hop.ttl] || 0) + w;
                }
                pttl = hop.ttl;
            }
            prouters = [];
            routers = [];
        }

        let edgelist = [];
        Object.keys(edges).forEach(function (key) {
            edgelist.push(edges[key]);
        });
        for (let stat of stats) {
            stat.avg = stat.rtt.avg();
            stat.min = stat.rtt.min();
            stat.max = stat.rtt.max();
            stat.sdv = stat.rtt.sdv();
        }

        return { "nodes": nodes, "edges": edgelist, "stats": stats, "start": start, "range": range, "loss": loss };
    }

    function tr_edges(prouters, to, edges, w) {
        for (let from in prouters) {
            let edge = from + "-" + to;
            if (!(edge in edges)) {
                edges[edge] = {
                    "id": edge,
                    "from": from,
                    "to": to,
                    "value": 0,
                    "color": "#000000"
                };
            }
            edges[edge].value += w;
        }
    }

    // A trace time as Start/End show it (day hh:mm:ss)
    function seen_time(ts) {
        const d = new Date(ts * 1000);
        return pad(d.getDate(), 2) + ' ' + pad(d.getHours(), 2) + ':'
            + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2);
    }

    function update_stats(hopid, hop, ts, stats, stats_ix, w) {
        let ix;
        if (hopid in stats_ix) {
            ix = stats_ix[hopid];
        } else {
            ix = stats.length;
            stats_ix[hopid] = ix;
        }

        if (!(ix in stats)) {
            stats[ix] = {
                address: hop.ip,
                router: hop.ip,
                return_report: "",
                seen: 0,
                loss: 0,
                hop: hop.ttl,
                rtt: new Stats()
            };
        }
        stats[ix].seen += w;
        stats[ix].rtt.add(hop.rtt);
        if (hop.hostname) {
            stats[ix].router = hop.hostname;
        }

        let t = seen_time(ts);
        if (typeof stats[ix].first_seen === "undefined") {
            stats[ix].first_seen = t;
        }
        stats[ix].last_seen = t;
    }

    // ====================================================================
    //  OpenSearch to esmond conversion
    // ====================================================================

    async function os2esmond_traceroute(os_json) {
        let esmond_json = [];
        // A grouped answer (#315): one trace per route and time bin, standing for doc_count traces
        let weights = null;
        if (os_json.aggregations && os_json.aggregations.bins) {
            const hits = [];
            weights = [];
            for (const b of os_json.aggregations.bins.buckets) {
                for (const p of b.paths.buckets) { hits.push(p.trace.hits.hits[0]); weights.push(p.doc_count); }
            }
            os_json = { hits: { hits: hits } };
        }
        const total = os_json.hits.hits.length;

        for (let tr = 0; tr < total; tr++) {
            if (tr && (tr % CHUNK) === 0) {
                set_progress(Math.round(40 * tr / total), 'Parsing traceroutes');
                await _yield();
            }
            // Only filter when the network actually pins a version (empty means
            // "all versions"; Number('') is 0, which dropped every trace).
            if (params['ip-version'] &&
                Number(params['ip-version']) !== Number(os_json.hits.hits[tr]._source.test.spec['ip-version']))
                continue;

            let esmond_tr = {};
            // Date.parse returns milliseconds; divide to keep ts in seconds
            // so the rest of the code (which uses `ts * 1000` for `new Date`)
            // works for both Esmond and OpenSearch sources.
            esmond_tr.ts = Math.floor(Date.parse(os_json.hits.hits[tr]._source['@timestamp']) / 1000);
            // the test's own ends: the timeline for a whole host groups by them
            esmond_tr.src  = os_json.hits.hits[tr]._source.test.spec.source;
            esmond_tr.dest = os_json.hits.hits[tr]._source.test.spec.dest;
            if (weights) esmond_tr.w = weights[tr];
            esmond_tr.val = [];
            for (let tr_query = 0; tr_query < os_json.hits.hits[tr]._source.result.json.length; tr_query++) {
                for (let hn = 0; hn < os_json.hits.hits[tr]._source.result.json[tr_query].length; hn++) {
                    let hop = {};
                    hop.ttl = hn + 1;
                    hop.query = 1;
                    hop.success = 1;
                    if (typeof os_json.hits.hits[tr]._source.result.json[tr_query][hn].ip !== 'undefined')
                        hop.ip = os_json.hits.hits[tr]._source.result.json[tr_query][hn].ip;
                    if (typeof os_json.hits.hits[tr]._source.result.json[tr_query][hn].hostname !== 'undefined')
                        hop.hostname = os_json.hits.hits[tr]._source.result.json[tr_query][hn].hostname;
                    if (typeof os_json.hits.hits[tr]._source.result.json[tr_query][hn].rtt !== 'undefined') {
                        hop.rtt = Number(os_json.hits.hits[tr]._source.result.json[tr_query][hn].rtt.slice(2, -1)) * 1000;
                    }
                    esmond_tr.val.push(hop);
                }
                esmond_json.push(esmond_tr);
            }
        }
        // the archive answers in no particular order; Hop stats and the variants read it as time order (#340)
        esmond_json.sort(function (a, b) { return a.ts - b.ts; });
        return esmond_json;
    }

    // ====================================================================
    //  Data fetching
    // ====================================================================

    function fetch_and_plot_json(slice) {
        show_awaiting(true);
        show_time_info(slice);
        in_slice = slice;

        let url;
        // more traces than one answer holds come back grouped, about one per timeline point (#315)
        const group = Math.max(1, Math.ceil((slice.end - slice.start) * Math.max(1, to_list.length) / TIMELINE_POINTS));

        // The archive is the one mapconfig.yml gives the network
        url = 'get-tracetests.pl?net=' + encodeURIComponent(params.net)
            + '&from=' + encodeURIComponent(params.from)
            + '&to=' + encodeURIComponent(params.to)
            // the slice's own period (whole seconds, as the script takes them)
            + '&start=' + encodeURIComponent(Math.floor(slice.start))
            + '&end=' + encodeURIComponent(Math.ceil(slice.end))
            // only the fields the viewer reads, and the largest page OpenSearch
            // allows: one request may carry every peer of a host
            + '&slim=1&size=10000&group=' + group;

        if (params['ip-version']) {
            url += '&ip_version=' + encodeURIComponent(params['ip-version']);
        }

        console.log('Fetching traceroutes via: ' + url);

        $.getJSON(url, async function (tr_json) {
            slice.tr_data = tr_json;
            if (params.api === 'opensearch') {
                set_progress(0, 'Parsing traceroutes');
                if (tr_json.aggregations) slice.grouped = { total: tr_json.hits.total.value, bin: group };
                slice.tr_data = await os2esmond_traceroute(tr_json);
            }
            await tr_slice_show(slice);
            update_timeline_items(slice);
        })
        .fail(function (jqxhr, textStatus, error) {
            let msg = "Failed to get traceroute data: " + textStatus + ", " + error;
            console.log(msg);
            show_popup(msg);
            show_awaiting(false);
        });
    }

    // ====================================================================
    //  vis.Network — topology graph
    // ====================================================================

    // The forces behind the layout. With min-RTT spring lengths on, the springs
    // have to win over node repulsion for the lengths to show: measured on a
    // 24-hop path, the default forces left the short/long hop lengths at
    // 360/480 px (rank correlation with RTT 0.6), these at 170/300 px (0.86).
    function physics_forces() {
        return rtt_lengths
            ? { gravitationalConstant: -4000,  centralGravity: 0.15, springLength: 170, springConstant: 0.2,  damping: 0.35, avoidOverlap: 0.2 }
            : { gravitationalConstant: -12000, centralGravity: 0.15, springLength: 170, springConstant: 0.03, damping: 0.35, avoidOverlap: 0.6 };
    }

    function plot_tree_json(data, divid, copy) {
        const layered = topo_layout === 'layered';
        if (!copy) last_plot = { data: data, divid: divid };
        // The layered layout places a node by its level: the hop it was first
        // seen at, the sender at 0.
        if (data && data.nodes) data.nodes.forEach(function (n) { n.level = n.hop || 0; });
        let opts = {
            physics: layered ? { enabled: false } : {
                solver: 'barnesHut',
                // 10 iterations was far too few - the graph was drawn before it
                // had settled, so it came out tangled and bunched up. Give it
                // room to spread: stronger repulsion, longer springs, and enough
                // iterations to actually converge.
                barnesHut: physics_forces(),
                stabilization: { enabled: true, iterations: 300, updateInterval: 25 },
                minVelocity: 0.75,
                timestep: 0.35
            },
            layout: layered ? {
                improvedLayout: false,
                // One row per hop, top down, like the traceroute listing and the
                // Paths view; "directed" orders the nodes within a row by where
                // their edges come from, which keeps most crossings out. The
                // spacing leaves room for a full host name per node.
                hierarchical: { enabled: true, direction: 'UD', sortMethod: 'directed', levelSeparation: 120, nodeSpacing: 250, treeSpacing: 250,
                                blockShifting: true, edgeMinimization: true, parentCentralization: true }
            } : { improvedLayout: true },
            nodes: {
                // Bigger boxes and type: at the zoom the whole topology fits
                // into, the labels were the first thing to become unreadable.
                font: { size: 15 },
                margin: 8,
                borderWidth: 1.5
            },
            edges: {
                // Edges used to scale up to 8px, so a handful of them crossing
                // the same area turned into a solid smear. Thin lines keep the
                // structure readable where they overlap; the width still varies
                // with the number of traces, just over a narrower range.
                width: 0.5,
                scaling: { min: 0.5, max: 3 },
                selectionWidth: 2,
                arrows: { middle: { enabled: true, scaleFactor: 0.8, type: 'arrow' } },
                // Fixed curves in the layered layout: the "dynamic" ones add a
                // support node per edge, which has no level to sit on.
                smooth: layered ? { enabled: true, type: 'cubicBezier', forceDirection: 'vertical', roundness: 0.45 } : { enabled: true, type: 'dynamic' }
            },
            interaction: {
                hover: true,
                hoverConnectedEdges: true,
                multiselect: false,
                navigationButtons: true
            }
        };

        let container = document.getElementById(divid);

        if (data.nodes.length < 1) {
            container.innerHTML = '<h2>Empty data set - missing data?</h2>';
            return -1;
        }

        fix_positions(data.nodes, data.stats, container);
        setTimeout(attach_float_legend, 0);   // after vis has taken the container
        let nodes_ds = new vis.DataSet(data.nodes);
        let edges_ds = new vis.DataSet(data.edges);
        topology = { nodes: nodes_ds, edges: edges_ds };

        if (copy) {
            new vis.Network(container, topology, opts);
        } else if (tree) {
            update_tree_json(tree, topology);
            setTimeout(function () { settle_layout(tree); }, 1500);
        } else {
            tree = new vis.Network(container, topology, opts);

            // Anchor the sender once the layout settles; the timeout is a
            // fallback for when the stabilisation event does not fire.
            tree.once('stabilizationIterationsDone', function () { settle_layout(tree); });
            setTimeout(function () { settle_layout(tree); }, 2500);

            // A graph laid out while its tab was hidden has no usable size, so
            // it shows up zoomed in and the user has to press "fit content".
            // Re-measure and fit whenever this tab becomes visible instead.
            const on_tab = function () {
                if (gone()) return;
                const c = el('treetainer');
                if (!c || c.offsetParent === null) return;   // still hidden
                setTimeout(function () {
                    try { tree.redraw(); settle_layout(tree); } catch (_) {}
                }, 60);
            };
            $('main#tabs').on('tabsactivate', on_tab);
            cleanups.push(function () { $('main#tabs').off('tabsactivate', on_tab); });

            tree.on("hoverNode", function (ev) {
                if (last_tr !== null)
                    last_tr.style.backgroundColor = last_tr_bgc;
                last_tr = document.getElementById(ev.node);
                if (last_tr !== null) {
                    last_tr_bgc = last_tr.style.backgroundColor;
                    last_tr.style.backgroundColor = "#e000a0";
                }
            });

            tree.on("selectNode", function (ev) {
                format_popup(ev.nodes[0], ev.pointer);
            });

            tree.on("oncontext", function (ev) {
                let adr = ev.nodes[0];
                let tr_el = document.getElementById(adr);
                if (tr_el !== null) tr_el.scrollIntoView(true);
            });

            tree.on("dragStart", function (ev) {
                let nodel = tree.getSelectedNodes();
                if (nodel.length > 0)
                    nodes_ds.update([{ id: nodel[0], fixed: false }]);
            });

            tree.on("dragEnd", function (ev) {
                let nodel = tree.getSelectedNodes();
                if (nodel.length > 0)
                    nodes_ds.update([{ id: nodel[0], fixed: true }]);
            });
        }
    }

    function update_positions(network) {
        let pos = network.getPositions();
        for (let p of pos) {
            positions[p.id] = p;
        }
    }

    function update_tree_json(network, data) {
        let g_nodes = network.body.data.nodes._data,
            g_edges = network.body.data.edges._data,
            g_ids = Object.keys(g_nodes),
            n_ids = Object.keys(data.nodes._data);

        // A node or a link that stays is brought up to date as well: its colours
        // follow the palette and the view (#148). Only the colours - its place
        // is its own.
        const drawn = function (item, keys) {
            const d = { id: item.id };
            keys.forEach(function (k) { if (item[k] !== undefined) d[k] = item[k]; });
            return d;
        };
        const stay_nodes = [], stay_edges = [];

        for (let n_id of n_ids) {
            if (!g_ids.includes(n_id)) {
                try { network.body.data.nodes.update(data.nodes._data[n_id]); }
                catch (err) { console.error('Error adding node in update_tree: ' + err); }
            } else {
                stay_nodes.push(drawn(data.nodes._data[n_id], ['color', 'font']));
            }
        }
        if (stay_nodes.length) {
            try { network.body.data.nodes.update(stay_nodes); }
            catch (err) { console.error('Error updating nodes in update_tree: ' + err); }
        }
        for (let g_id of g_ids) {
            if (!n_ids.includes(g_id)) {
                try { network.body.data.nodes.remove(g_nodes[g_id]); }
                catch (err) { console.error('Error removing node in update_tree: ' + err); }
            }
        }

        let eg_ids = Object.keys(g_edges),
            en_ids = Object.keys(data.edges._data);

        for (let en_id of en_ids) {
            if (!eg_ids.includes(en_id)) {
                try { network.body.data.edges.update(data.edges._data[en_id]); }
                catch (err) { console.error('Error adding edge in update_tree: ' + err); }
            } else {
                stay_edges.push(drawn(data.edges._data[en_id], ['color']));
            }
        }
        if (stay_edges.length) {
            try { network.body.data.edges.update(stay_edges); }
            catch (err) { console.error('Error updating edges in update_tree: ' + err); }
        }
        for (let eg_id of eg_ids) {
            if (!en_ids.includes(eg_id)) {
                try { network.body.data.edges.remove(g_edges[eg_id]); }
                catch (err) { console.error('Error removing edge in update_tree: ' + err); }
            }
        }
    }

    // ====================================================================
    //  Graph reduction / collapsing
    // ====================================================================

    // "Simple view": the same topology with the noise taken out (issue #148).
    //
    //   - hops that never answered ("<ttl>*") are dropped - they carry no
    //     address, so they say nothing beyond "something was here";
    //   - nodes that report the same host name are merged into one, since
    //     several addresses of one router should read as one router;
    //   - local loops (an edge that starts and ends at the same node, which
    //     merging can also create) are removed;
    //   - the sender is always kept. It used to disappear here, because the
    //     old filter only admitted nodes that had a statistics record and the
    //     hop-zero node has none;
    //   - what is left is still capped per hop, now keeping the nodes most
    //     traces actually went through rather than whichever came first;
    //   - the destinations are kept as well. One that fell past the cap of
    //     its hop used to vanish from the view.
    function reduce_graph(data) {
        const START = 'start';
        const is_unanswered = function (id) { return /\*$/.test(String(id)); };

        // Which node does each id end up as? Same label - same node. A hop that
        // never answered keeps an id of its own: it is dropped from the drawing,
        // but the walk below still has to pass through it.
        const by_label = Object.create(null), merge = Object.create(null);
        for (const node of data.nodes) {
            if (node.id === START || is_unanswered(node.id)) continue;
            const label = node.label || node.id;
            if (by_label[label] === undefined) by_label[label] = node.id;
            merge[node.id] = by_label[label];
        }
        const merged = function (id) {
            if (id === START) return START;
            if (is_unanswered(id)) return '*' + id;      // its own, never merged
            return merge[id];
        };

        // Build the surviving nodes, folding the merged ones together.
        const kept = Object.create(null);
        for (const node of data.nodes) {
            if (is_unanswered(node.id)) continue;
            if (node.id === START) { kept[START] = Object.assign({}, node); continue; }
            const id = merged(node.id);
            if (!kept[id]) {
                kept[id] = Object.assign({}, node, { id: id });
            } else if (typeof node.n === 'number') {
                kept[id].n = (kept[id].n || 0) + node.n;
            }
        }

        // Cap the width of each hop, busiest first, sender and destinations exempt.
        const per_hop = {};
        for (const id in kept) {
            if (id === START) continue;
            const hop = kept[id].hop;
            (per_hop[hop] = per_hop[hop] || []).push(kept[id]);
        }
        const admitted = Object.create(null);
        if (kept[START]) admitted[START] = kept[START];
        for (const hop in per_hop) {
            per_hop[hop]
                .sort(function (a, b) { return (b.n || 0) - (a.n || 0); })
                .forEach(function (n, i) { if (i < max_parallel || is_dest[n.id] || is_dest[n.label]) admitted[n.id] = n; });
        }

        // Adjacency over the merged ids, dropped nodes included: the walk needs
        // them to find what lies on the far side.
        const out = Object.create(null);
        for (const edge of data.edges) {
            const f = merged(edge.from), t = merged(edge.to);
            if (!f || !t || f === t) continue;
            (out[f] = out[f] || []).push({ to: t, edge: edge });
        }

        // Re-point the edges at the surviving nodes. Where a node was dropped -
        // a hop that never answered, or one past the per-hop cap - the walk
        // carries on through it to the next node that survives and links to
        // that one instead, so removing a node cannot cut the graph in two
        // (issue #175). Such a link is dashed, the way the full view marks a
        // stretch with non-responding routers in it.
        const MAX_SKIP = 8;                       // a run of dropped hops to cross
        const edge_by_key = {};
        const add = function (from, to, edge, bridged, value) {
            if (from === to) return;
            const key = from + '\u0000' + to;
            if (!edge_by_key[key]) {
                edge_by_key[key] = Object.assign({}, edge, { id: key, from: from, to: to, value: value });
                if (bridged) {
                    edge_by_key[key].dashes = true;
                    edge_by_key[key].title = 'through hops that were dropped from this view';
                }
            } else {
                if (typeof value === 'number') edge_by_key[key].value = (edge_by_key[key].value || 0) + value;
                // a link seen both ways stays solid: it is a real hop somewhere
                if (!bridged) { delete edge_by_key[key].dashes; delete edge_by_key[key].title; }
            }
        };
        for (const from in admitted) {
            const seen = Object.create(null);
            const walk = function (at, depth, first_edge, value) {
                if (depth > MAX_SKIP) return;
                const links = out[at] || [];
                for (const l of links) {
                    const v = Math.min(value, typeof l.edge.value === 'number' ? l.edge.value : value);
                    if (admitted[l.to]) {
                        add(from, l.to, first_edge || l.edge, depth > 0, v);
                    } else if (!seen[l.to]) {
                        seen[l.to] = true;
                        walk(l.to, depth + 1, first_edge || l.edge, v);
                    }
                }
            };
            walk(from, 0, null, Infinity);
        }
        for (const k in edge_by_key) { if (!isFinite(edge_by_key[k].value)) delete edge_by_key[k].value; }

        return {
            nodes: Object.keys(admitted).map(function (k) { return admitted[k]; }),
            edges: Object.keys(edge_by_key).map(function (k) { return edge_by_key[k]; }),
            stats: data.stats
        };
    }

    function collapse_nodes(data) {
        let min_collapse = 3;
        let c_factor = 2;
        let nodes = [];
        let kanter = [];
        let hop = [];
        let collapse = Object.create(null);
        let collapsed = Object.create(null);

        for (let s1 of data.stats) {
            hop[s1.address] = s1.hop;
            for (let s2 of data.stats) {
                let a1 = s1.address;
                let a2 = s2.address;
                if (a1 !== a2 && s1.hop === s2.hop
                    && prefiks(s1.address) === prefiks(s2.address)
                    && (Math.abs(s1.seen - s2.seen) * c_factor < (s1.seen + s2.seen) / 2)) {

                    if (!(collapse[a2] || collapse[a1])) {
                        let collto = a1;
                        while (typeof collapse[collto] !== 'undefined') {
                            if (collapse[collto] === collto) {
                                delete collapse[collto];
                            } else {
                                collto = collapse[collto];
                            }
                        }
                        collapse[a2] = collto;
                        if (typeof collapsed[a1] === 'undefined') {
                            collapsed[a1] = 0;
                        }
                        collapsed[a1]++;
                    }
                }
            }
        }

        for (let node of data.nodes) {
            if (collapse[node.id]) {
                if (collapsed[collapse[node.id]] > min_collapse) {
                    continue;
                } else {
                    delete collapse[node.id];
                }
            }
            if (collapsed[node.id] > min_collapse) {
                node.label = prefiks('C:' + node.id);
            }
            nodes.push(node);
        }

        for (let edge of data.edges) {
            let from_e = edge.from, to_e = edge.to;
            let myedge = Object.assign({}, edge);
            let colla = false;
            if (typeof collapse[to_e] !== 'undefined') {
                myedge.to = collapse[to_e];
                colla = true;
            }
            if (typeof collapse[from_e] !== 'undefined') {
                myedge.from = collapse[from_e];
                colla = true;
            }
            if (!colla) {
                kanter.push(myedge);
            }
        }

        // document collapses for popup
        for (let stat of data.stats) {
            stat.collapses = '';
            if (collapsed[stat.address] > 0) {
                for (let s2 of data.stats) {
                    if (collapse[s2.address] === stat.address) {
                        stat.collapses += s2.address + "\n";
                    }
                }
            }
        }

        return { nodes: nodes, edges: kanter, stats: data.stats };
    }

    // ====================================================================
    //  Node positioning
    // ====================================================================

    // Park the sender (hop zero) above and left of everything else, so every
    // topology reads the same way. It has to run after the layout has settled:
    // vis works in its own coordinate space, not container pixels, so a position
    // picked up front (e.g. 15,15) just lands in the middle of the graph.
    // The force layout settles into whatever shape it likes - typically about as
    // tall as it is wide - while the pane it lives in is wide and short. Fitting
    // that into the pane is then limited by height, and everything ends up drawn
    // small (measured: a 2823x2362 layout in a 1066x448 pane fits at 0.17, i.e.
    // ~10px nodes). Stretching the settled positions towards the pane's own
    // proportions costs nothing structurally - no edge crosses that did not
    // cross before - and buys ~40% more zoom, so nodes and labels get bigger.
    function spread_to_pane(network) {
        let cw, ch;
        try {
            cw = network.canvas.frame.canvas.clientWidth;
            ch = network.canvas.frame.canvas.clientHeight;
        } catch (_) { return; }
        if (!cw || !ch) return;

        let pos;
        try { pos = network.getPositions(); } catch (_) { return; }
        const ids = Object.keys(pos);
        if (ids.length < 3) return;

        const xs = ids.map(function (i) { return pos[i].x; });
        const ys = ids.map(function (i) { return pos[i].y; });
        const minx = Math.min.apply(null, xs), maxx = Math.max.apply(null, xs);
        const miny = Math.min.apply(null, ys), maxy = Math.max.apply(null, ys);
        const bw = maxx - minx, bh = maxy - miny;
        if (bw < 1 || bh < 1) return;

        let k = Math.sqrt((cw / ch) / (bw / bh));
        if (!isFinite(k) || k <= 0) return;
        if (Math.abs(k - 1) < 0.05) return;          // already close enough
        k = Math.max(0.6, Math.min(1.8, k));          // never distort wildly

        const cx = (maxx + minx) / 2, cy = (maxy + miny) / 2;
        ids.forEach(function (id) {
            network.moveNode(id, cx + (pos[id].x - cx) * k, cy + (pos[id].y - cy) / k);
        });
    }

    // Reshape first, then pin the sender relative to the final positions.
    //
    // Both steps need a laid-out canvas: while the tab is still hidden (a reload
    // restores it in the background) the canvas has no width, the proportions
    // cannot be computed and fit() lands on a meaningless scale that nothing
    // corrects afterwards. So wait for a real canvas rather than acting on a
    // zero-sized one. Repeat calls are harmless - once the layout matches the
    // pane, the reshape is a no-op.
    function settle_layout(network, retries) {
        if (retries === undefined) retries = 8;
        let cw = 0;
        try { cw = network.canvas.frame.canvas.clientWidth; } catch (_) { /* not ready */ }
        if (cw < 50) {
            if (retries > 0) setTimeout(function () { settle_layout(network, retries - 1); }, 400);
            return;
        }
        if (topo_layout === 'layered') { stagger_layered(network); view_layered(network); return; }
        spread_to_pane(network);
        anchor_start_node(network);
    }

    // vis puts every node of a hop at the same height, so two long host names
    // in one row run into each other. Give a row as many lanes as it needs:
    // walk it left to right and drop a node one lane lower whenever its box
    // would touch the last one already placed in that lane. The rows are then
    // re-stacked with a constant gap, which is wider than the lane step, so a
    // hop still reads as one band.
    function stagger_layered(network) {
        let pos;
        try { pos = network.getPositions(); } catch (_) { return; }
        const ids = Object.keys(pos);
        if (ids.length < 2) return;

        const box = {};
        let nh = 30;
        for (const id of ids) {
            let b;
            try { b = network.getBoundingBox(id); } catch (_) { return; }
            if (!b || !isFinite(b.left) || !isFinite(b.right)) return;
            box[id] = b;
            nh = Math.max(nh, b.bottom - b.top);
        }

        const rows = {};
        for (const id of ids) { const k = Math.round(pos[id].y); (rows[k] = rows[k] || []).push(id); }
        const keys = Object.keys(rows).map(Number).sort(function (a, b) { return a - b; });

        const GAP_X = 18;                       // clear space between two names
        const LANE = Math.round(nh) + 8;        // one lane below, boxes clear
        const ROW_GAP = 130;                    // between one hop and the next
        let cursor = keys[0];
        const moves = [];
        for (const k of keys) {
            const arr = rows[k].slice().sort(function (a, b) { return pos[a].x - pos[b].x; });
            const lane_right = [];
            let lanes = 0;
            for (const id of arr) {
                let lane = 0;
                while (lane_right[lane] !== undefined && box[id].left < lane_right[lane] + GAP_X) lane++;
                lane_right[lane] = box[id].right;
                if (lane > lanes) lanes = lane;
                moves.push({ id: id, y: cursor + lane * LANE });
            }
            cursor += lanes * LANE + ROW_GAP;
        }
        for (const m of moves) { try { network.moveNode(m.id, pos[m.id].x, m.y); } catch (_) {} }
    }

    // The layered drawing of a long path is far taller than the pane. Fitting
    // it whole would shrink the names past reading, so show it at the largest
    // scale that fits its width, starting at the top, and let the user pan
    // down the path the way the Paths view scrolls.
    function view_layered(network) {
        let pos, cw, ch;
        try { pos = network.getPositions(); cw = network.canvas.frame.canvas.clientWidth; ch = network.canvas.frame.canvas.clientHeight; } catch (_) { return; }
        const ids = Object.keys(pos);
        if (!ids.length || !cw || !ch) return;
        let minx = Infinity, maxx = -Infinity, miny = Infinity;
        ids.forEach(function (i) { minx = Math.min(minx, pos[i].x); maxx = Math.max(maxx, pos[i].x); miny = Math.min(miny, pos[i].y); });
        const scale = Math.max(0.4, Math.min(1, (cw - 40) / (maxx - minx + 300)));   // 300: room for the names at the edges
        try { network.moveTo({ position: { x: (minx + maxx) / 2, y: miny + (ch / scale) / 2 - 70 }, scale: scale, animation: false }); } catch (_) { /* not ready */ }
    }

    // Stop, start and the spring lengths all act on the physics engine, which
    // the layered layout does not run. Grey them out there rather than let
    // them scatter the rows.
    function sync_topo_buttons() {
        const layered = topo_layout === 'layered';
        const titles = {
            stop: 'Hold the layout still',
            start: 'Let the layout settle again',
            rttlen: "Let each edge ask for a length matching the minimum RTT its hop adds, so a site's routers gather and the long hauls stretch"
        };
        ['stop', 'start', 'rttlen'].forEach(function (k) {
            const btn = el(k);
            if (!btn) return;
            btn.disabled = layered;
            btn.title = layered ? 'Only in the Free layout - the layered one places the rows itself' : titles[k];
        });
    }

    // Switch between the layered and the free layout. vis cannot turn its
    // hierarchical layout on or off on a live network, so the graph is
    // rebuilt from what it currently shows.
    function set_topo_layout(mode) {
        topo_layout = mode === 'free' ? 'free' : 'layered';
        try { localStorage.setItem('microdep-tracetree-topo', topo_layout); } catch (_) {}
        const lb = el('layered'), fb = el('free');
        if (lb) lb.setAttribute('aria-pressed', topo_layout === 'layered' ? 'true' : 'false');
        if (fb) fb.setAttribute('aria-pressed', topo_layout === 'free' ? 'true' : 'false');
        sync_topo_buttons();
        if (tree && last_plot) {
            try { tree.destroy(); } catch (_) {}
            tree = null;
            plot_tree_json(last_plot.data, last_plot.divid, false);
        }
    }

    function anchor_start_node(network) {
        if (!network) return;
        let pos;
        try { pos = network.getPositions(); } catch (_) { return; }
        if (!pos || !pos['start']) return;
        let minx = null, miny = null;
        for (const id in pos) {
            if (id === 'start') continue;
            minx = (minx === null) ? pos[id].x : Math.min(minx, pos[id].x);
            miny = (miny === null) ? pos[id].y : Math.min(miny, pos[id].y);
        }
        if (minx === null) return;
        try {
            network.body.data.nodes.update({
                id: 'start',
                x: Math.round(minx - 160),
                y: Math.round(miny - 160),
                fixed: true,
                physics: false
            });
            network.fit();
        } catch (err) { console.log('anchor_start_node: ' + err); }
    }

    function fix_positions(nodes, stats, container) {
        let minx = 15, maxx = container.clientWidth - 30;
        let miny = 15, maxy = container.clientHeight - 30;

        let last = stats.length - 1;
        if (last >= 0) {
            let starti = find_node(nodes, stats[0].address);
            let endi = find_node(nodes, stats[last].address);

            if (starti !== null && endi !== null) {

                if (stats[0].latitude <= stats[last].latitude) {
                    nodes[starti].y = maxy;
                    nodes[endi].y = miny;
                } else {
                    nodes[starti].y = miny;
                    nodes[endi].y = maxy;
                }
                if (stats[0].longitude <= stats[last].longitude) {
                    nodes[starti].x = maxx;
                    nodes[endi].x = minx;
                } else {
                    nodes[starti].x = minx;
                    nodes[endi].x = maxx;
                }
                // Only a positional hint now - the sender above is the anchor, and
                // a second fixed node would fight it.
            }
        }
    }

    // ====================================================================
    //  Reporting — stats table
    // ====================================================================

    function report_stats(data) {
        let html = '';
        if (data.start) {
            let d = new Date(data.start * 1000);
            html += '<h3>From ' + d.toLocaleDateString() + ' ' + d.toLocaleTimeString();
            if (data.range) {
                html += ' for ' + readable_range(data.range);
            }
            html += '</h3>';
        }

        let table_id = id + '-stats-table';
        html += '<table id="' + table_id + '" class="sortable">'
            + '<thead><tr>' + [['Hop', 'hop'], ['Router', 'router'], ['Avg ms', 'avg'], ['Min', 'min'], ['Max', 'max'], ['Sdv', 'sdv'],
                ['Loss%', 'loss'], ['Seen', 'seen'], ['Address', 'address'], ['Start', 'start'], ['End', 'end'], ['Error', 'error']]
                .map(function (c) { return '<th title="' + HOP_HELP[c[1]] + '">' + c[0] + '</th>'; }).join('') + '</tr></thead><tbody>';
        const loss = hop_loss(data);

        let phop;
        let sorted = data.stats.slice();
        sorted.sort(function (a, b) {
            if (a.hop === b.hop)
                return b.seen - a.seen;
            else
                return a.hop - b.hop;
        });

        $.each(sorted, function (index, point) {
            let hops = point.hop;
            if (phop == point.hop) {
                hops = '';
            }
            phop = point.hop;
            // Router names are PTR records and the rest comes from the archive
            // too, so every text cell is escaped.
            html += '<tr id="' + escapeHtml(point.address) + '"><td>' + hops + '</td>'
                + '<td>' + escapeHtml(point.router) + '</td>'
                + '<td class="num">' + point.avg.toFixed(1) + '</td>'
                + '<td class="num">' + point.min.toFixed(1) + '</td>'
                + '<td class="num">' + point.max.toFixed(1) + '</td>'
                + '<td class="num">' + point.sdv.toFixed(1) + '</td>';
            html += '<td class="num">';
            if (hops !== '') html += loss[point.hop];   // on the hop's first row
            html += '<td class="num">' + point.seen + '</td>'
                + '<td>' + escapeHtml(point.address) + '</td>'
                + '<td>' + escapeHtml(point.first_seen) + '</td>'
                + '<td>' + escapeHtml(point.last_seen) + '</td>'
                + '<td>' + escapeHtml(point.return_report) + '</td>'
                + '</tr>';
        });
        html += '</tbody></table>';

        el('stats').innerHTML = html;
        let tbl = document.getElementById(table_id);
        if (tbl && typeof sorttable !== 'undefined') {
            sorttable.makeSortable(tbl);
        }
    }

    // ====================================================================
    //  Reporting — traceroute variants
    // ====================================================================

    // Group traceroute samples by route fingerprint, then render each unique
    // variant as a hop table (first occurrence) followed by a collapsible
    // summary of how many later samples took the same route.
    function report_trace(report_type, tr_data) {
        const trace_el = el('trace');
        if (!tr_data || !tr_data.length) {
            trace_el.innerHTML = '<h2>Traceroute variants</h2>' +
                '<p class="trace-empty">No traceroute samples in this period.</p>';
            return;
        }

        // Pass 1 — group shots by fingerprint
        const variants = [];                  // [{ hash, last_ttl, samples: [shot,...] }]
        const variant_index_by_hash = {};
        for (const shot of tr_data) {
            let hash = '';
            let last_ttl = 0;
            for (const hop of shot.val) {
                if (hop.ip) {
                    last_ttl = hop.ttl;
                    hash += hop.ttl + hop.ip;
                }
            }
            let idx = variant_index_by_hash[hash];
            if (idx === undefined) {
                idx = variants.length;
                variant_index_by_hash[hash] = idx;
                variants.push({ hash: hash, last_ttl: last_ttl, samples: [] });
            }
            variants[idx].samples.push(shot);
        }
        variant_names = {};
        for (const shot of tr_data) {
            for (const hop of shot.val) {
                if (hop.ip && hop.hostname && !variant_names[hop.ip]) variant_names[hop.ip] = hop.hostname;
            }
        }

        // Pass 2 — render. Variants are placed in a responsive grid so the
        // compact tables flow side-by-side (multiple per row) instead of
        // stacking, matching the original web UI.
        let html = '<div class="trace-variants-head"><h2>Traceroute variants</h2>' +
            '<button type="button" class="knapp" id="' + id + '-names" title="Hops without a name in the archive keep their address">' +
            (show_names ? 'Show addresses' : 'Show names') + '</button></div>';
        html += '<div class="trace-variants-grid">';
        variants.forEach(function (v, i) {
            html += '<div class="trace-variant-block" data-variant="' + i + '">';
            html += '<label class="trace-variant-select" title="Select for comparison">' +
                      '<input type="checkbox" class="trace-variant-checkbox" data-variant="' + i + '"> ' +
                      '<span>compare</span>' +
                    '</label>';
            html += render_variant_table(v.samples[0], v.last_ttl, i, v.samples.reduce(function (n, s) { return n + (s.w || 1); }, 0));

            const repeats = v.samples.slice(1);
            if (repeats.length > 0) {
                const list_id = id + '-repeats-' + i;
                html += '<div class="trace-repeats">';
                html += '<button type="button" class="trace-repeats-toggle" data-target="' + list_id + '" aria-expanded="false">';
                html +=   '<span class="trace-repeats-chevron">▸</span>';
                html +=   '<span class="trace-repeats-label">' +
                            repeats.length + ' more sample' + (repeats.length === 1 ? '' : 's') +
                          '</span>';
                html += '</button>';
                html += '<ul class="trace-repeats-list" id="' + list_id + '" hidden>';
                for (const r of repeats) {
                    const d = new Date(r.ts * 1000);
                    html += '<li>' + d.toLocaleDateString() + ' ' + d.toLocaleTimeString() + (r.w > 1 ? ' (' + r.w + ' traceroutes)' : '') + '</li>';
                }
                html += '</ul>';
                html += '</div>';
            }
            html += '</div>';
        });
        html += '</div>';

        // Floating "compare bar" — appears once any variant is checked.
        html += '<div class="trace-compare-bar" id="' + id + '-compare-bar" hidden>';
        html += '<span class="trace-compare-count">0 selected</span>';
        html += '<button type="button" class="knapp trace-compare-btn" id="' + id + '-compare-btn" disabled>Compare</button>';
        html += '<button type="button" class="knapp trace-clear-btn" id="' + id + '-clear-btn">Clear</button>';
        html += '</div>';

        // Comparison modal (hidden by default).
        html += '<div class="trace-modal-overlay" id="' + id + '-modal" hidden>';
        html += '<div class="trace-modal" role="dialog" aria-modal="true">';
        html += '<div class="trace-modal-header">';
        html += '<span class="trace-modal-title">Compare variants</span>';
        html += '<button type="button" class="trace-modal-close" id="' + id + '-modal-close" aria-label="Close">&times;</button>';
        html += '</div>';
        html += '<div class="trace-modal-body" id="' + id + '-modal-body"></div>';
        html += '</div>';
        html += '</div>';

        trace_el.innerHTML = html;
        wire_repeats_toggle(trace_el);
        wire_compare(trace_el, variants);
        const names_btn = el('names');
        names_btn.addEventListener('click', function () {
            show_names = !show_names;
            names_btn.textContent = show_names ? 'Show addresses' : 'Show names';
            try { localStorage.setItem('microdep-tracetree-names', show_names ? '1' : '0'); } catch (_) {}
            trace_el.querySelectorAll('td[data-ip]').forEach(function (td) {
                const ip = td.dataset.ip, name = variant_names[ip];
                td.innerHTML = show_names ? name_html(name) : escapeHtml(ip);
                td.title = show_names ? ip : name;
            });
            variants_unfit = true;
            fit_variant_boxes();
        });
        variants_unfit = true;
        fit_variant_boxes();
    }

    // Every variant box is wide enough for the widest table (names wrapped at dots), so none sticks out
    function fit_variant_boxes() {
        const trace_el = el('trace');
        const grid = trace_el && trace_el.querySelector('.trace-variants-grid');
        if (!grid || grid.offsetParent === null) return;   // hidden: sized when shown
        variants_unfit = false;
        let w = 0;
        grid.querySelectorAll('table.trace-variant').forEach(function (t) {
            t.style.width = 'min-content';
            w = Math.max(w, t.getBoundingClientRect().width);
            t.style.width = '';
        });
        const cs = getComputedStyle(grid.firstElementChild);
        w += parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
        grid.style.setProperty('--variant-min', Math.ceil(w) + 'px');
    }

    // Address cell: a named hop shows its name on mouse-over, or with "Show names" on the address
    function addr_td(ip, text, cls) {
        const name = ip ? variant_names[ip] : undefined;
        let attrs = cls ? ' class="' + cls + '"' : '';
        if (!name) return '<td' + attrs + '>' + escapeHtml(text) + '</td>';
        attrs += ' data-ip="' + escapeHtml(ip) + '" title="' + escapeHtml(show_names ? ip : name) + '"';
        return '<td' + attrs + '>' + (show_names ? name_html(name) : escapeHtml(text)) + '</td>';
    }

    // a long name wraps after its dots
    function name_html(name) {
        return escapeHtml(name).split('.').join('.<wbr>');
    }

    // Wire expand/collapse for "N more samples" badges
    function wire_repeats_toggle(trace_el) {
        trace_el.querySelectorAll('.trace-repeats-toggle').forEach(function (btn) {
            btn.addEventListener('click', function () {
                const list = document.getElementById(btn.dataset.target);
                const chev = btn.querySelector('.trace-repeats-chevron');
                if (!list) return;
                if (list.hidden) {
                    list.hidden = false;
                    btn.setAttribute('aria-expanded', 'true');
                    btn.classList.add('expanded');
                    if (chev) chev.textContent = '▾';
                } else {
                    list.hidden = true;
                    btn.setAttribute('aria-expanded', 'false');
                    btn.classList.remove('expanded');
                    if (chev) chev.textContent = '▸';
                }
            });
        });
    }

    // Wire the compare-bar interaction and modal rendering
    let _compareChart = null;
    function _render_compare_chart(canvas, variants, selected) {
        if (!canvas || typeof Chart === 'undefined') return;
        if (_compareChart) { try { _compareChart.destroy(); } catch (_) {} _compareChart = null; }

        const PALETTE = ['#2f81f7', '#ef4444', '#22c55e', '#f59e0b', '#a855f7', '#06b6d4', '#ec4899'];
        const cs = getComputedStyle(document.documentElement);
        function tk(name, fb) { const v = cs.getPropertyValue(name).trim(); return v || fb; }
        const text2  = tk('--c-text-2',  '#b1b8c2');
        const text3  = tk('--c-text-3',  '#7e8794');
        const border = tk('--c-border',  '#2a313a');
        const elev   = tk('--c-elevated','#1c2229');

        const cols = selected.map(i => ({ idx: i, v: variants[i] }));
        cols.forEach(c => {
            c.by_ttl = {};
            for (const hop of c.v.samples[0].val) {
                if (hop.ttl > c.v.last_ttl) break;
                if (c.by_ttl[hop.ttl]) continue;
                c.by_ttl[hop.ttl] = hop;
            }
        });
        const max_ttl = cols.reduce((m, c) => Math.max(m, c.v.last_ttl), 0);

        // Datasets: one line per variant. spanGaps lets us connect across
        // unresponsive hops (null RTT) instead of stopping at the first
        // gap, which makes the overall shape easier to read for sparse
        // traces.
        const labels = [];
        for (let t = 1; t <= max_ttl; t++) labels.push(t);
        const datasets = cols.map((c, i) => {
            const colour = PALETTE[i % PALETTE.length];
            return {
                label: 'V' + c.idx,
                data: labels.map(ttl => {
                    const h = c.by_ttl[ttl];
                    return (h && typeof h.rtt === 'number') ? h.rtt : null;
                }),
                borderColor: colour,
                backgroundColor: colour + '22',
                pointBackgroundColor: colour,
                pointBorderColor: '#fff',
                pointRadius: 3.5,
                pointHoverRadius: 6,
                borderWidth: 2,
                tension: 0.2,
                spanGaps: true
            };
        });

        _compareChart = new Chart(canvas, {
            type: 'line',
            data: { labels: labels, datasets: datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'nearest', intersect: false, axis: 'x' },
                scales: {
                    x: {
                        title: { display: true, text: 'Hop (TTL)', color: text3, font: { size: 11, weight: '600' } },
                        grid:  { color: border, drawBorder: false },
                        ticks: { color: text3, font: { size: 11 } }
                    },
                    y: {
                        title: { display: true, text: 'RTT (ms)', color: text3, font: { size: 11, weight: '600' } },
                        grid:  { color: border, drawBorder: false },
                        ticks: { color: text3, font: { size: 11 } },
                        beginAtZero: true
                    }
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        labels: { color: text2, font: { size: 12 }, boxWidth: 14, boxHeight: 14, usePointStyle: true, pointStyle: 'circle', padding: 12 }
                    },
                    tooltip: {
                        backgroundColor: elev,
                        // Explicit titleColor / bodyColor — without them
                        // Chart.js defaults to white, which is invisible
                        // on the light-mode tooltip background.
                        titleColor: tk('--c-text', '#e6e9ee'),
                        bodyColor:  text2,
                        borderColor: border,
                        borderWidth: 1,
                        padding: 10,
                        cornerRadius: 8,
                        usePointStyle: true,
                        callbacks: {
                            title: items => 'Hop ' + items[0].label,
                            label: ctx => ctx.dataset.label + ': ' + (ctx.parsed.y == null ? '—' : ctx.parsed.y.toFixed(2) + ' ms')
                        }
                    }
                }
            }
        });
    }

    function wire_compare(trace_el, variants) {
        const compare_bar  = document.getElementById(id + '-compare-bar');
        const compare_btn  = document.getElementById(id + '-compare-btn');
        const clear_btn    = document.getElementById(id + '-clear-btn');
        const modal        = document.getElementById(id + '-modal');
        const modal_close  = document.getElementById(id + '-modal-close');
        const modal_body   = document.getElementById(id + '-modal-body');
        const count_el     = compare_bar.querySelector('.trace-compare-count');

        function get_selected() {
            return Array.from(trace_el.querySelectorAll('.trace-variant-checkbox:checked'))
                .map(cb => parseInt(cb.dataset.variant, 10));
        }
        function update_bar() {
            const sel = get_selected();
            count_el.textContent = sel.length + ' selected';
            compare_bar.hidden = sel.length < 1;
            compare_btn.disabled = sel.length < 2;
        }

        trace_el.querySelectorAll('.trace-variant-checkbox').forEach(cb => {
            cb.addEventListener('change', function () {
                cb.closest('.trace-variant-block').classList.toggle('selected', cb.checked);
                update_bar();
            });
        });

        compare_btn.addEventListener('click', function () {
            const sel = get_selected();
            if (sel.length < 2) return;
            modal_body.innerHTML = render_comparison(variants, sel);
            // RTT-per-hop chart above the comparison table — one line per
            // selected variant. variants already carry samples[0].val[{ttl,
            // rtt}] + last_ttl, exactly what _render_compare_chart reads.
            var chartWrap = document.createElement('div');
            chartWrap.className = 'trace-compare-chart-wrap';
            var chartCanvas = document.createElement('canvas');
            chartCanvas.className = 'trace-compare-chart';
            chartWrap.appendChild(chartCanvas);
            modal_body.insertBefore(chartWrap, modal_body.firstChild);
            modal.hidden = false;
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(function () { _render_compare_chart(chartCanvas, variants, sel); });
            } else {
                _render_compare_chart(chartCanvas, variants, sel);
            }
        });
        clear_btn.addEventListener('click', function () {
            trace_el.querySelectorAll('.trace-variant-checkbox:checked').forEach(cb => {
                cb.checked = false;
                cb.closest('.trace-variant-block').classList.remove('selected');
            });
            update_bar();
        });
        modal_close.addEventListener('click', function () { modal.hidden = true; });
        modal.addEventListener('click', function (e) {
            if (e.target === modal) modal.hidden = true;     // click outside closes
        });
    }

    // Build the side-by-side comparison table for the selected variants.
    function render_comparison(variants, selected) {
        const cols = selected.map(i => ({ idx: i, v: variants[i] }));

        // Build a per-variant TTL→hop lookup
        cols.forEach(c => {
            c.by_ttl = {};
            for (const hop of c.v.samples[0].val) {
                if (hop.ttl > c.v.last_ttl) break;
                if (c.by_ttl[hop.ttl]) continue;   // first hop per TTL wins
                c.by_ttl[hop.ttl] = hop;
            }
        });

        const max_ttl = cols.reduce((m, c) => Math.max(m, c.v.last_ttl), 0);

        let html = '<table class="trace-compare-table">';
        html += '<thead><tr><th rowspan="2">Hop</th>';
        cols.forEach(c => {
            html += '<th colspan="2" class="trace-compare-vno">' +
                      '<span class="variant-no">' + c.idx + '</span>' +
                    '</th>';
        });
        html += '</tr><tr>';
        cols.forEach(() => { html += '<th>Address</th><th>RTT&nbsp;ms</th>'; });
        html += '</tr></thead><tbody>';

        for (let ttl = 1; ttl <= max_ttl; ttl++) {
            const ips = cols.map(c => (c.by_ttl[ttl] && c.by_ttl[ttl].ip) || '');
            const non_empty = ips.filter(ip => ip);
            // Treat "all empty" as same (no responses on any variant) and
            // "all set + identical" as same; only mark as diff when at least
            // one variant has an IP and others either differ or are missing.
            let row_cls = 'same';
            if (non_empty.length > 0) {
                const all_match_first = non_empty.every(ip => ip === non_empty[0]);
                const all_present = ips.every(ip => ip !== '');
                if (!all_match_first || !all_present) row_cls = 'diff';
            }

            html += '<tr class="' + row_cls + '"><td class="hop">' + ttl + '</td>';
            cols.forEach(c => {
                const hop = c.by_ttl[ttl];
                const ip = (hop && hop.ip) ? hop.ip : '—';
                const rtt = (hop && hop.rtt !== undefined) ? hop.rtt.toFixed(1) : '—';
                html += addr_td(hop && hop.ip, ip, 'addr');
                html += '<td class="num">' + rtt + '</td>';
            });
            html += '</tr>';
        }
        html += '</tbody></table>';
        return html;
    }

    function render_variant_table(shot, last_ttl, variant_no, sample_count) {
        const start_d = new Date(shot.ts * 1000);
        const date_str = start_d.toLocaleDateString() + ' ' + start_d.toLocaleTimeString();
        let html = '<table class="trace-variant">';
        html += '<caption><span class="variant-no">' + variant_no + '</span>' +
                ' first seen ' + date_str +
                ' <span class="variant-count" title="Total samples taking this route">(' + sample_count + 'x)</span>' +
                '</caption>';
        html += '<thead><tr><th>Hop</th><th class="ipadr">Address</th><th>Roundtrip&nbsp;ms</th></tr></thead>';
        html += '<tbody>';
        for (const hop of shot.val) {
            if (hop.ttl > last_ttl) break;
            html += '<tr>' +
                      '<td>' + escapeHtml(hop.ttl) + '</td>' +
                      addr_td(hop.ip, hop.ip) +
                      '<td class="num">' + (hop.rtt !== undefined ? hop.rtt.toFixed(1) : '') + '</td>' +
                    '</tr>';
        }
        html += '</tbody></table>';
        return html;
    }

    // ====================================================================
    //  Stats chart data (plot_stats_hops)
    // ====================================================================

    function plot_stats_hops(data) {
        // Prepares chart data structure; Highcharts plotting was removed from original.
        let chartdata = [];
        let phop;
        $.each(data.stats, function (index, s) {
            chartdata.push({
                x: parseInt(s.hop ? s.hop : phop),
                y: s.seen,
                z: s.avg,
                host: s.router,
                avg: s.avg,
                min: s.min,
                max: s.max,
                sdv: s.sdv,
                loss: s.loss
            });
            phop = s.hop;
        });
    }

    // ====================================================================
    //  Popup (replaces alert() from original)
    // ====================================================================

    function format_popup(adr, pointer) {
        if (!in_slice || !in_slice.tree) return;
        const s = in_slice.tree.stats.find(function (st) { return st.address === adr; });
        if (!s) return format_popup_other(adr);
        const ms = function (v) { return typeof v === 'number' ? v.toFixed(1) : v; };
        // every Hop stats value, RTTs in one row and seen/start/end in another (#344)
        let html = '<table class="tracetree-popup-table">'
            + popup_row('Router', HOP_HELP.router, [['', s.router]])
            + popup_row('Address', HOP_HELP.address, [['', s.address]])
            + popup_row('Hop', 'Hop number (TTL) on the path, and the share of traces with no answer at that hop',
                        [['', s.hop], ['loss', hop_loss(in_slice.tree)[s.hop] + '%']])
            + popup_row('RTT ms', 'Round-trip time to this router in ms: average, minimum, maximum and standard deviation',
                        [['avg', ms(s.avg)], ['min', ms(s.min)], ['max', ms(s.max)], ['sdv', ms(s.sdv)]])
            + popup_row('Seen', 'Traces in which this router answered at this hop, and the first and last time it did (day hh:mm:ss)',
                        [['', s.seen], ['start', s.first_seen], ['end', s.last_seen]]);
        if (s.return_report) html += popup_row('Error', HOP_HELP.error, [['', s.return_report]]);
        if (s.collapses) html += popup_row('Collapsed', 'Addresses at this hop drawn as this one node', [['', s.collapses.trim().split('\n').join(', ')]]);
        show_popup(html + '</table>', true, pointer);
    }

    // Router Details of the source node and of the no-answer ('<hop>*') nodes, which have no Hop stats row (#344)
    function format_popup_other(adr) {
        const tree = in_slice.tree;
        const no_rtt = [['avg', 'n/a'], ['min', 'n/a'], ['max', 'n/a'], ['sdv', 'n/a']];
        let html = '<table class="tracetree-popup-table">';
        if (adr === 'start') {
            let n = 0, first = Infinity, last = -Infinity;
            for (const tr of in_slice.tr_data || []) {
                n += tr.w || 1;
                first = Math.min(first, tr.ts);
                last = Math.max(last, tr.ts);
            }
            html += popup_row('Source', 'The host the traceroutes are sent from', [['', params.from]])
                + popup_row('Hop', HOP_HELP.hop, [['', 0]])
                + popup_row('RTT ms', 'No round-trip time: the traceroutes start here', no_rtt)
                + popup_row('Traces', 'Traceroutes in this time window, and the first and last of them (day hh:mm:ss)',
                            [['', n], ['start', n ? seen_time(first) : 'n/a'], ['end', n ? seen_time(last) : 'n/a']]);
        } else if (/^\d+\*$/.test(adr)) {
            const hop = parseInt(adr, 10);
            html += popup_row('Router', 'No router answered at this hop', [['', 'no answer']])
                + popup_row('Hop', 'Hop number (TTL) on the path, and the share of traces with no answer at that hop',
                            [['', hop], ['loss', hop_loss(tree)[hop] + '%']])
                + popup_row('RTT ms', 'No round-trip time: no answer', no_rtt)
                + popup_row('Seen', 'Traces with no answer at this hop', [['', tree.loss[hop] || 0]]);
        } else {
            const popup = el('popup');
            if (popup) popup.style.display = 'none';
            return;
        }
        show_popup(html + '</table>', true);
    }

    function show_popup(content, isHtml /*, pointer (unused, panel is fixed) */) {
        let popup = el('popup');
        // The popup is anchored to the top-right of the graph area, mirroring
        // the "Link Details" panel on the main microdep map.
        const treetainer = el('treetainer');
        if (!popup) {
            let div = document.createElement('div');
            div.id = id + '-popup';
            div.className = 'tracetree-popup';
            div.innerHTML =
                '<div class="tracetree-popup-header">' +
                  '<span class="tracetree-popup-title">Router Details</span>' +
                  '<button class="tracetree-popup-close" type="button" aria-label="Close">&times;</button>' +
                '</div>' +
                '<div class="tracetree-popup-body"></div>';
            (treetainer || document.getElementById(id + '-inner')).appendChild(div);
            popup = div;
            popup.querySelector('.tracetree-popup-close').addEventListener('click', function () {
                popup.style.display = 'none';
            });
        }
        let body = popup.querySelector('.tracetree-popup-body');
        if (isHtml) body.innerHTML = content;
        else        body.textContent = content;
        popup.style.display = 'flex';
    }

    // ====================================================================
    //  Time display (replaces show_time_slice / show_time_span)
    // ====================================================================

    function show_time_info(slice) {
        if (!slice.start || !slice.end) return;
        let start_d = new Date(slice.start * 1000);
        let end_d = new Date(slice.end * 1000);
        let t_range = readable_range(slice.range);
        let text = start_d.toLocaleDateString() + ' ' + start_d.toLocaleTimeString()
            + ' + ' + t_range;
        if (slice.grouped) text += P_DOT + slice.grouped.total + ' traceroutes, one shown per route and ' + tline_fmt_dur(slice.grouped.bin);

        // Update the timeline container title area if it exists
        let nav = el('timeline-container');
        if (nav) {
            let info = nav.querySelector('.tracetree-timeinfo');
            if (!info) {
                info = document.createElement('div');
                info.className = 'tracetree-timeinfo';
                nav.insertBefore(info, nav.firstChild);
            }
            info.textContent = text;
        }
    }

    // ====================================================================
    //  Timeline functions
    // ====================================================================

    function init_timeline() {
        let options = {
            configure: false,
            maxHeight: 200,
            multiselect: true,
            stack: false
        };
        let container = el('timeline');
        if (!container) return;
        timeline = new vis.Timeline(container, {}, options);

        timeline.on('doubleClick', function (parms) {
            if (last_select) {
                clearInterval(last_select);
            }
            zoom_by_factor(parms, 2);
        });

        timeline.on('select', function (parms) {
            // A point stands for the traceroutes of its bin: zoom to the time they span
            const bins = parms.items.map(function (i) { return timeline_bins[i] || { start: i, end: i }; });
            const start = Math.min.apply(null, bins.map(function (b) { return b.start; }));
            const end = Math.max.apply(null, bins.map(function (b) { return b.end; }));
            if (parms.items.length > 1) {
                zoom_by_timeline_slice(start, end - start);
            } else if (parms.items.length === 1) {
                if (last_select) {
                    clearInterval(last_select);
                }
                last_select = setTimeout(function () {
                    zoom_by_timeline_slice(start, Math.max(1, end - start));
                }, update_interval);
            }
        });

        timeline.on('timechanged', function (parms) {
            if (parms.id === 'end') {
                let start = timeline.getCustomTime('start') / 1000;
                let end = parms.time / 1000;
                let range = end - start;
                zoom_by_timeline_slice(start, range);
            }
        });

        timeline.on('rangechanged', function (parms) {
            if (parms.byUser) {
                let right = new Date().getTime();
                let rangems = (parms.end - parms.start) / 3;
                if (parms.end < right) right = parms.end;

                let range = rangems / 1000;
                let start = (right - rangems) / 1000;

                if (parms.event.type === 'panend') {
                    zoom_by_timeline_slice(start, range);
                } else if (parms.event.type === 'wheel') {
                    if (last_rangechange) {
                        clearInterval(last_rangechange);
                    }
                    last_rangechange = setTimeout(function () {
                        zoom_by_timeline_slice(start, range);
                    }, update_interval);
                }
                try { timeline.removeCustomTime('newstart'); } catch (e) { /* ignore */ }
                try { timeline.removeCustomTime('newend'); } catch (e) { /* ignore */ }
                timeline.redraw();
            }
            timeline.redraw();
        });

        timeline.on('rangechange', function (parms) {
            if (parms.byUser) {
                let win = timeline.getWindow();
                let left = win.start.getTime();
                let range = (win.end.getTime() - left) / 3;
                let start = left + range;
                let end = start + range;

                try {
                    timeline.getCustomTime('newstart');
                } catch (err) {
                    timeline.addCustomTime(undefined, 'newstart');
                    timeline.addCustomTime(undefined, 'newend');
                    timeline.setCustomTimeTitle('New start', 'newstart');
                    timeline.setCustomTimeTitle('New end', 'newend');
                }
                timeline.setCustomTime(start, 'newstart');
                timeline.setCustomTime(end, 'newend');
            }
        });

        timeline.addCustomTime(undefined, 'start');
        timeline.addCustomTime(undefined, 'end');
        timeline.setCustomTimeTitle('Start', 'start');
        timeline.setCustomTimeTitle('End', 'end');
    }

    function show_timeline(tr_data) {
        let items = [];
        $.each(tr_data, function (ix, shot) {
            let t = new Date(shot.ts * 1000);
            items.push({ 'id': shot.ts, 'type': 'point', 'start': t });
        });
        let vis_items = new vis.DataSet(items);
        timeline.setItems(vis_items);
    }

    // One point per time bin, at most TIMELINE_POINTS: a point per traceroute (8640 a day
    // at a 10 s interval) took the timeline half a minute to draw (#315)
    const TIMELINE_POINTS = 500;
    let timeline_bins = Object.create(null);   // point id (first ts of the bin) -> { start, end, n }

    function update_timeline_items(n_slice) {
        // A grouped trace covers its whole bin (#315); where finer data is loaded, it counts instead
        const loaded = slices.filter(function (s) { return s.tr_data; });
        const bin_of = function (s) { return s.grouped ? s.grouped.bin : 0; };
        let ids = Object.create(null), stamps = [], items = [];
        for (let slice of loaded) {
            const b = bin_of(slice);
            for (let tr of slice.tr_data) {
                if (b && loaded.some(function (s) { return bin_of(s) < b && tr.ts >= s.start && tr.ts < s.end; })) continue;
                const key = tr.ts + ' ' + tr.dest;             // two peers may be traced in the same second
                if (!ids[key]) {
                    const t = b ? Math.floor(tr.ts / b) * b : tr.ts;
                    stamps.push({ ts: t, end: t + b, w: tr.w || 1 });
                    ids[key] = true;
                }
            }
        }
        stamps.sort(function (a, b) { return a.ts - b.ts; });
        const width = stamps.length > TIMELINE_POINTS ? (stamps[stamps.length - 1].ts - stamps[0].ts) / TIMELINE_POINTS : 0;
        timeline_bins = Object.create(null);
        let bin = null;
        for (const s of stamps) {
            if (!bin || (s.ts !== bin.start && s.ts - bin.start >= width)) {
                bin = { start: s.ts, end: s.end, n: 0 };
                timeline_bins[s.ts] = bin;
            }
            bin.end = Math.max(bin.end, s.end);
            bin.n += s.w;
        }
        for (const id in timeline_bins) {
            const b = timeline_bins[id];
            const item = { id: b.start, 'type': 'point', 'start': new Date(b.start * 1000) };
            if (b.n > 1) item.title = b.n + ' traceroutes, ' + new Date(b.start * 1000).toLocaleTimeString() + ' - ' + new Date(b.end * 1000).toLocaleTimeString();
            items.push(item);
        }
        let vis_items = new vis.DataSet(items);
        timeline.setItems(vis_items);
    }

    function update_timeline_window(slice) {
        let start = slice.start * 1000;
        let end = slice.end * 1000;
        let range = slice.range * 1000;
        timeline.setCustomTime(start, 'start');
        timeline.setCustomTime(end, 'end');
        timeline.setWindow(start - range, end + range);
        show_awaiting(false);
    }

    function zoom_by_factor(parms, factor) {
        let win = timeline.getWindow();
        let start = win.start.getTime() / 1000;
        let wrange = (win.end.getTime() / 1000 - start);
        let center = parms.time / 1000;
        let range = wrange / 3 / factor;
        start = center - range / 2;
        zoom_by_timeline_slice(start, range);
    }

    function zoom_by_timeline_slice(start, range) {
        show_awaiting(true);

        let n_slice = { start: start, range: range, end: start + range };

        let extract = tr_slice(start, range);
        if (extract.length > 0) {
            n_slice.tr_data = extract;
            n_slice.slice_no = compute_slice_count(range);
            tr_slice_show(n_slice);
        } else {
            fetch_and_plot_json(n_slice);
        }
        slices.push(n_slice);
    }

    function scroll_by_step(step) {
        let p_start = timeline.getCustomTime('start') / 1000;
        let p_end = timeline.getCustomTime('end') / 1000;
        let range = p_end - p_start;
        zoom_by_timeline_slice(p_start + range * step, range);
    }

    // ====================================================================
    //  Copy tab
    // ====================================================================

    function copy_div(div_suffix) {
        let from_el = el(div_suffix);
        let timetext = 'copy' + (copy_no++);
        let tab_container = el('tabs');

        let li = '<li><a href="#' + id + '-' + timetext + '">' + timetext + '</a></li>';
        $(li).appendTo('#' + id + '-tabs .ui-tabs-nav');
        $('<div id="' + id + '-' + timetext + '"></div>').appendTo('#' + id + '-tabs');
        $('#' + id + '-tabs').tabs("refresh");

        let copy = document.getElementById(id + '-' + timetext);
        copy.style.width = from_el.style.width;
        copy.style.height = from_el.style.height;
        copy.innerHTML = from_el.innerHTML;

        plot_tree_json(current_slice.tree, id + '-' + timetext, true);
    }

    // ====================================================================
    //  Build inner HTML and initialise
    // ====================================================================

    function build_html() {
        let container = document.getElementById(id);
        if (!container) {
            console.error('tracetree_tab: container #' + id + ' not found');
            return false;
        }

        const esc = function (x) { return String(x).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
        const peers_label =
            (from ? ' from <strong>' + esc(from) + '</strong>' : '') +
            (multi ? ' to <strong title="' + esc(to_list.join(', ')) + '">' + to_list.length + ' peers</strong>'
                   : (to ? ' to <strong>' + esc(to) + '</strong>' : ''));

        container.innerHTML = `
<div id="${id}-inner" class="tracetree-inner">
  <div class="tracetree-header">
    <span class="tracetree-title">Traceroute</span>
    <span class="tracetree-peers">${peers_label}</span>
    <button class="knapp tracetree-exit-max" id="${id}-unmaximize"
            title="Leave the maximized view (Esc)">&#x2715; Exit</button>
  </div>
  <div id="${id}-tabs" class="tracetree-tabs-wrap">
    <ul>
      <li><a href="#${id}-topo">Topology</a></li>
      <li><a href="#${id}-paths">Paths</a></li>
      <li><a href="#${id}-tline">Timeline</a></li>
      <li><a href="#${id}-stats">Hop stats</a></li>
      <li><a href="#${id}-trace">Traceroute</a></li>
      <li><a href="#${id}-docs">Docs</a></li>
    </ul>
    <div id="${id}-topo" class="tracetree-topo">
      <div class="tracetree-graph" id="${id}-treetainer">
        <div class="tracetree-busy" id="${id}-awaiting">
          <div class="spinner spinner-lg"></div>
          <div class="tracetree-progress" id="${id}-progress">Processing topology…</div>
          <div class="tracetree-progressbar"><span id="${id}-progressfill"></span></div>
        </div>
      </div>
      <div class="tracetree-sidebar">
        <div class="topo-controls">
          <div class="topo-group">
            <span class="topo-group-label">Size</span>
            <button class="knapp topo-btn" id="${id}-fullscreen" title="Hand the graph the whole screen">Full screen</button>
            <button class="knapp topo-btn" id="${id}-maximize" title="Hand the graph the whole tab, keeping the browser as it is">Maximize</button>
          </div>
          <div class="topo-group">
            <span class="topo-group-label">Detail</span>
            <button class="knapp topo-btn" id="${id}-simple" title="Drop unanswered hops, merge same-named nodes and remove local loops">Simple</button>
            <button class="knapp topo-btn" id="${id}-full" title="Every hop as measured">Full</button>
          </div>
          <div class="topo-group">
            <span class="topo-group-label">Layout</span>
            <button class="knapp topo-btn" id="${id}-layered" aria-pressed="${topo_layout === 'layered' ? 'true' : 'false'}"
                    title="One row per hop, top down, the same every time; nodes can still be dragged">Layered</button>
            <button class="knapp topo-btn" id="${id}-free" aria-pressed="${topo_layout === 'free' ? 'true' : 'false'}"
                    title="Force layout: the graph finds its own shape">Free</button>
          </div>
          <div class="topo-group">
            <span class="topo-group-label">Forces</span>
            <button class="knapp topo-btn" id="${id}-stop">Stop</button>
            <button class="knapp topo-btn" id="${id}-start">Start</button>
            <button class="knapp topo-btn" id="${id}-rttlen" aria-pressed="${rtt_lengths ? 'true' : 'false'}">RTT lengths</button>
          </div>
        </div>
        <div class="topo-group">
          <span class="topo-group-label">Legend</span>
          <div id="${id}-legend"></div>
        </div>
      </div>
    </div>
    <div id="${id}-paths" class="tracetree-paths">
      <div class="tracetree-paths-bar">
        <div class="tracetree-paths-legend">
          <span class="tp-lg"><i class="tp-sw tp-lo"></i>hop adds &lt; 1 ms</span>
          <span class="tp-lg"><i class="tp-sw tp-mid"></i>1 &ndash; 10 ms</span>
          <span class="tp-lg"><i class="tp-sw tp-hi"></i>&gt; 10 ms</span>
          <span class="tp-lg"><i class="tp-sw tp-na"></i>no reply</span>
          <span class="tp-lg"><i class="tp-dot tp-src"></i>source</span>
          <span class="tp-lg"><i class="tp-dot tp-dst"></i>destination</span>
        </div>
        <div class="tracetree-paths-ctls">
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Flow</span>
            <div class="tp-seg" role="group" aria-label="Orientation">
              <button type="button" class="knapp" id="${id}-paths-vert" aria-pressed="true" title="Top-down: one lane per hop, names beside the nodes">&darr; Down</button>
              <button type="button" class="knapp" id="${id}-paths-horiz" aria-pressed="false" title="Left-to-right: the whole path in one glance">&rarr; Across</button>
            </div>
          </div>
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Detail</span>
            <div class="tp-seg" role="group" aria-label="Hop detail">
              <button type="button" class="knapp" id="${id}-paths-full" aria-pressed="true" title="Every hop as measured">Full</button>
              <button type="button" class="knapp" id="${id}-paths-simple" aria-pressed="false" title="Drop the hops that never answered and the local loops, as the topology's simple view does">Simple</button>
            </div>
          </div>
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Hops</span>
            <div class="tp-seg" role="group" aria-label="Hop folding">
              <button type="button" class="knapp" id="${id}-paths-compact" aria-pressed="true" title="Fold runs of hops with no branching into one segment; click a segment to open it">Compact</button>
              <button type="button" class="knapp" id="${id}-paths-every" aria-pressed="false" title="Show every hop">Every hop</button>
            </div>
          </div>
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Routes</span>
            <div class="tp-seg" role="group" aria-label="Routes shown">
              <button type="button" class="knapp" id="${id}-paths-top" aria-pressed="true">Top 6</button>
              <button type="button" class="knapp" id="${id}-paths-all" aria-pressed="false">All</button>
            </div>
          </div>
        </div>
      </div>
      <div class="tracetree-paths-charts">
        <div class="tracetree-paths-main">
          <div class="tracetree-paths-sub"><h3>${multi ? 'Routes to every peer' : 'Paths by hop'}</h3><span>${multi ? 'every traceroute from this host in one picture: shared hops merge, peers are the leaves, coloured as their link is on the map &middot; ' : ''}ribbon width = traces through that link &middot; colour = minimum RTT the hop adds &middot; click a segment to open it, a route below to isolate it</span></div>
          <div class="tracetree-paths-scroll" id="${id}-paths-scroll1"><svg id="${id}-paths-svg" role="img" aria-label="Traceroute paths by hop"></svg></div>
        </div>
        <div class="tracetree-paths-side">
          <div class="tracetree-paths-sub"><h3>Latency profile</h3><span>median RTT per hop, log scale &middot; accent = dominant route &middot; grey = other routes &middot; shaded = min&ndash;max of all traces</span></div>
          <div class="tracetree-paths-scroll" id="${id}-paths-scroll2"><svg id="${id}-paths-prof" role="img" aria-label="Round-trip time by hop"></svg></div>
        </div>
      </div>
      <div class="tracetree-paths-sub"><h3>Distinct routes</h3><span id="${id}-paths-note"></span></div>
      <div class="tracetree-paths-routes"><table id="${id}-paths-table"><thead><tr><th class="num">#</th><th>Share</th><th class="num">Traces</th><th class="num">Hops</th><th>Leaves dominant route at</th><th class="num">Median RTT at end</th><th>Route</th></tr></thead><tbody></tbody></table></div>
      <div class="tracetree-paths-tip" id="${id}-paths-tip"></div>
    </div>
    <div id="${id}-tline" class="tracetree-paths tracetree-tline">
      <div class="tracetree-paths-bar">
        <div class="tracetree-paths-legend" id="${id}-tline-legend"></div>
        <div class="tracetree-paths-ctls">
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Colour</span>
            <div class="tp-seg" role="group" aria-label="Cell colour">
              <button type="button" class="knapp" id="${id}-tline-excess" aria-pressed="true" title="How far the hop's RTT is above its minimum in this period: shows when a hop got slower">Above min</button>
              <button type="button" class="knapp" id="${id}-tline-adds" aria-pressed="false" title="RTT the hop adds over the previous responding hop, per traceroute">Hop adds</button>
            </div>
          </div>
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label">Detail</span>
            <div class="tp-seg" role="group" aria-label="Hop detail">
              <button type="button" class="knapp" id="${id}-tline-full" aria-pressed="true" title="Every hop as measured">Full</button>
              <button type="button" class="knapp" id="${id}-tline-simple" aria-pressed="false" title="Drop the hops that never answered and the local loops, as the topology's simple view does">Simple</button>
            </div>
          </div>
          <div class="tracetree-paths-ctl">
            <span class="tp-ctl-label" id="${id}-tline-rows-label">Hops</span>
            <div class="tp-seg" role="group" aria-label="Rows shown">
              <button type="button" class="knapp" id="${id}-tline-all" aria-pressed="true">All</button>
              <button type="button" class="knapp" id="${id}-tline-vary" aria-pressed="false" title="Only hops where the host changes or the latency moves by 1 ms or more">Only changing</button>
            </div>
          </div>
        </div>
      </div>
      <div class="tracetree-paths-sub"><h3 id="${id}-tline-h3">Route and latency over time</h3><span id="${id}-tline-desc"></span></div>
      <div class="tracetree-paths-legend tracetree-tline-routes" id="${id}-tline-routes"></div>
      <div class="tracetree-paths-scroll" id="${id}-tline-scroll"><svg id="${id}-tline-svg" role="img" aria-label="Traceroute route and latency over time"></svg></div>
      <div class="tracetree-paths-sub"><span id="${id}-tline-note"></span></div>
      <div class="tracetree-paths-tip" id="${id}-tline-tip"></div>
    </div>
    <div id="${id}-stats"></div>
    <div id="${id}-trace"></div>
    <div id="${id}-docs" class="tracetree-docs">
      <h2>Traceroute reports</h2>
      <p>The traceroutes are collected using normal traceroute that probes hops in sequence and
      varies port numbers and by hit different flows each time and causes the various load sharing paths in the network to be seen.
      That means it does not report a particular route, just samples of nodes available on the various paths to the destination.</p>

      <p>The viewer opens on <em>Paths</em>; the sub-tab you leave it on is remembered for next time.</p>
      <h3>Topology</h3>
      <p>To construct a likely network topology we have connected nodes that appear in adjacent rows in a particular traceroute report, and then aggregating all single reports to an overall multipath-graph. One series of traceroutes is more likely to represent the state of the routing table at the time of execution, but routing can change any time so a true picture of the topology can not be constructed, and edges in the graph might not represent an actual network connection.</p>
      <p>The arrow keys move whichever of these views is on screen: they pan the topology, the same as the buttons at the bottom left of the graph, and scroll the Paths and Timeline charts, sideways along the chart and up and down through the pane. Hold shift to move further per press.</p>
      <p>Dashed lines means there are non-responding routers between nodes. Color scale is log(e) responses. Hover nodes to see links and corresponding table entry. Select node to scroll to table entry. Drag nodes to fix. <span style="color: var(--c-err)">Red</span> nodes marks it as the end of traceroute - i.e. no further route.</p>
      <p><em>Layered</em> (the default) puts every node in the row of its hop, top down, with no physics: the path reads as the chain it is, the drawing is the same every time, and nodes can still be dragged. <em>Free</em> is the force layout, which finds its own shape. <em>Stop layout</em>, <em>Start layout</em> and <em>RTT lengths</em> drive the physics engine, so they apply to the free layout only and are greyed out in the layered one. In the free layout <em>RTT lengths</em> lets every edge ask for a length matching the minimum RTT its hop adds, on a log scale, so a site&rsquo;s routers gather and the long hauls stretch; switch it off for evenly spaced edges.</p>

      <h3>Paths</h3>
      <p>The same traceroutes laid out by hop: one lane per hop, ribbons between lanes as wide as the number of traceroutes that took that link, coloured by the minimum RTT the hop adds. The dominant route is the thickest band; alternatives peel off and rejoin around it. Runs of hops with no branching fold into one segment that opens on click. Click a route in the table to isolate it.</p>
      <p>Opened for a whole host (from the map&rsquo;s node popup, the <em>All peers</em> button in the Peers list, or by ticking pairs there and pressing <em>Show selected</em>) the same view draws every route from that host at once: shared hops merge into a trunk, the peers are the leaves, and each leaf takes the colour its link has on the map for the selected property.</p>
      <p><em>Full</em> and <em>Simple</em> filter the traces the way the topology's simple view does: the hops that never answered and the hosts that answer again at the next hop are left out. The hops that remain keep their own number, so a lane still means the same hop in every route, and a link that crosses a dropped hop simply spans two lanes. The switch appears in both the Paths and the Timeline bar and drives the same filter, so a route keeps its number in both.</p>
      <h3>Timeline</h3>
      <p>The same traceroutes laid out by time, one column each (binned when more than fit). The barcode on top shows which route every traceroute took, so a change of route, and how long it held, is a change of colour. The heatmap shows latency at every hop, by default how far above the hop&rsquo;s minimum in the period it was, so a hop that starts queueing changes colour in its row at that time; hatching marks a different host than the reference route&rsquo;s at that hop. The line at the bottom is the round-trip time to the last responding hop. Click a column to isolate its route in the Paths view. For a whole host the rows are the peers instead: a cell is the RTT to the peer above its minimum, or which of its routes was taken, and the lines are the RTT to every peer.</p>
      <h3>Navigation</h3>
      <p>The navigation is for finding the time window to make traceroute reports for.
      To the left you see the time for the currently shown time slice.
      With the right part you can use a slider to choose a sub-interval and buttons to zoom in and out
      of the enclosing interval.</p>
      <dl>
        <dt>Previous</dt><dd>moves the time window one step back in time</dd>
        <dt>Next</dt><dd>moves the time window one step forward in time</dd>
      </dl>
    </div>
  </div>
  <div id="${id}-timeline-container" class="tracetree-timeline-wrap">
    <div id="${id}-timeline"></div>
    <div class="tracetree-nav">
      <button class="knapp" id="${id}-prev">&#x25C2; Previous</button>
      <button class="knapp" id="${id}-next">Next &#x25B8;</button>
    </div>
  </div>
</div>`;
        return true;
    }

    function bind_buttons() {
        // Fullscreen toggle
        let fs_btn = el('fullscreen');
        if (fs_btn) {
            fs_btn.addEventListener('click', function () {
                let treeC = el('treetainer');
                if (!document.fullscreenElement) {
                    treeC.requestFullscreen().catch(function (err) {
                        console.log('Fullscreen request failed: ' + err.message);
                    });
                } else {
                    document.exitFullscreen();
                }
            });
        }

        // Maximize: give the topology the whole content area without going
        // fullscreen - drop the tab strips, the control column and the timeline,
        // keep the "from ... to ..." header and an exit button. The left nav is
        // folded away too (and put back on exit, unless it was already folded).
        let restore_sidebar = false;
        function set_maximized(on) {
            document.body.classList.toggle('tracetree-maximized', on);
            const sidebar = document.getElementById('sidebar');
            if (on) {
                if (sidebar && !sidebar.classList.contains('collapsed')) {
                    const t = document.getElementById('sidebarToggle');
                    if (t) { t.click(); restore_sidebar = true; }
                }
            } else if (restore_sidebar) {
                const o = document.getElementById('openSidebarBtn');
                if (o) o.click();
                restore_sidebar = false;
            }
            // The graph just changed size in a way no layout event covers.
            setTimeout(function () {
                try { if (tree) { tree.redraw(); settle_layout(tree); } } catch (_) {}
            }, 350);
        }

        const max_btn = el('maximize');
        if (max_btn) max_btn.addEventListener('click', function () { set_maximized(true); });

        const unmax_btn = el('unmaximize');
        if (unmax_btn) unmax_btn.addEventListener('click', function () { set_maximized(false); });

        on_outside(document, 'keydown', function (ev) {
            if (gone()) return;
            if (ev.key === 'Escape' && document.body.classList.contains('tracetree-maximized')) {
                set_maximized(false);
            }
            // the comparison modal is rebuilt with every slice shown: one listener here, not one per slice
            const m = el('modal');
            if (ev.key === 'Escape' && m && !m.hidden) m.hidden = true;
        });

        // Simple view — reduce graph
        let simple_btn = el('simple');
        if (simple_btn) {
            simple_btn.addEventListener('click', function () {
                if (in_slice && in_slice.tree) {
                    let reduced = reduce_graph(in_slice.tree);
                    topo_simple = true;
                    plot_tree_json(reduced, id + '-treetainer', false);
                }
            });
        }

        // The map tells when its palette switch is used.
        on_outside(document, 'microdep-palette-changed', function () { if (!gone()) repaint_palette(); });

        // Full view — re-show current slice
        let full_btn = el('full');
        if (full_btn) {
            full_btn.addEventListener('click', function () {
                if (in_slice) {
                    tr_slice_show(in_slice);
                }
            });
        }

        // Stop layout physics
        let stop_btn = el('stop');
        if (stop_btn) {
            stop_btn.addEventListener('click', function () {
                if (tree) {
                    tree.setOptions({ physics: { enabled: false } });
                }
            });
        }

        // Start layout physics
        let start_btn = el('start');
        if (start_btn) {
            start_btn.addEventListener('click', function () {
                if (tree) {
                    tree.setOptions({ physics: { enabled: true } });
                }
            });
        }

        // Layered / free layout
        sync_topo_buttons();
        let layered_btn = el('layered'), free_btn = el('free');
        if (layered_btn) layered_btn.addEventListener('click', function () { if (topo_layout !== 'layered') set_topo_layout('layered'); });
        if (free_btn) free_btn.addEventListener('click', function () { if (topo_layout !== 'free') set_topo_layout('free'); });

        // Min-RTT spring lengths on / off
        let rttlen_btn = el('rttlen');
        if (rttlen_btn) {
            rttlen_btn.addEventListener('click', function () {
                rtt_lengths = !rtt_lengths;
                rttlen_btn.setAttribute('aria-pressed', rtt_lengths ? 'true' : 'false');
                try { localStorage.setItem('microdep-tracetree-rttlen', rtt_lengths ? '1' : '0'); } catch (_) {}
                apply_rtt_lengths();
            });
        }

        // Arrow keys pan the topology, like the buttons on the graph itself.
        // vis can bind keys of its own, but only to the whole window (which
        // would take the arrows away from the rest of the page) or to a canvas
        // the user has clicked first. This listens while the Topology sub-tab
        // is the one on screen, and stays out of the way of text fields.
        //
        // In the capture phase, and propagation stops once the key is used:
        // the arrows are otherwise the tab strips' own, since jQuery UI moves
        // between tabs with them whenever a tab has the focus - which it does
        // as soon as the user has clicked one. Its handler sits on the strip,
        // below the document, so it would run first and change the tab.
        // A box rather than offsetParent, so the maximized view counts as shown.
        const on_screen = function (sfx) {
            const e = el(sfx);
            if (!e) return null;
            const r = e.getBoundingClientRect();
            return (r.width > 0 && r.height > 0) ? e : null;
        };
        on_outside(document, 'keydown', function (ev) {
            if (gone()) return;
            if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
            const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
            if (!step) return;
            const t = ev.target;
            if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;

            // The topology pans; Paths and Timeline, which are drawings in a
            // scrolling pane, scroll - sideways along the chart, up and down
            // through the pane.
            let handled = false;
            if (tree && on_screen('topo')) {
                let scale, pos;
                try { scale = tree.getScale(); pos = tree.getViewPosition(); } catch (_) { return; }
                const px = (ev.shiftKey ? 260 : 90) / (scale || 1);  // shift moves a screenful at a time
                try { tree.moveTo({ position: { x: pos.x + step[0] * px, y: pos.y + step[1] * px }, animation: false }); handled = true; } catch (_) {}
            } else {
                // Paths has two charts side by side on the same columns; move
                // both, so they stay aligned however the scroll sync behaves.
                const view = on_screen('paths') ? { pane: el('paths'), across: [el('paths-scroll1'), el('paths-scroll2')] }
                           : on_screen('tline') ? { pane: el('tline'), across: [el('tline-scroll')] }
                           : null;
                if (view) {
                    const px = ev.shiftKey ? 380 : 120;
                    if (step[0]) {
                        const lead = view.across[0];
                        if (lead) {
                            const to = Math.max(0, Math.min(lead.scrollWidth - lead.clientWidth, lead.scrollLeft + step[0] * px));
                            view.across.forEach(function (sc) { if (sc) sc.scrollLeft = to; });
                        }
                    }
                    if (step[1] && view.pane) view.pane.scrollTop += step[1] * px;
                    handled = true;
                }
            }
            if (!handled) return;
            ev.preventDefault();
            ev.stopPropagation();
        }, true);

        // Previous / Next navigation
        let prev_btn = el('prev');
        if (prev_btn) {
            prev_btn.addEventListener('click', function () {
                scroll_by_step(-1);
            });
        }

        let next_btn = el('next');
        if (next_btn) {
            next_btn.addEventListener('click', function () {
                scroll_by_step(1);
            });
        }
    }

    // ── Main initialisation ───────────────────────────────────────────

    if (!build_html()) return;
    root = document.getElementById(id);

    // Init jQuery UI tabs. Paths opens first - it reads the routes better than
    // the force layout - unless the user last left the viewer on another
    // sub-tab, which is remembered (#148).
    const subtab_index = function (sfx) {
        const links = $('#' + id + '-tabs > ul > li > a');
        for (let i = 0; i < links.length; i++) if (links.eq(i).attr('href') === '#' + id + '-' + sfx) return i;
        return 0;
    };
    let remembered = 'paths';
    try { remembered = localStorage.getItem('microdep-tracetree-subtab') || 'paths'; } catch (_) { /* private mode */ }
    $('#' + id + '-tabs').tabs({ active: subtab_index(remembered) });

    // The timeline is irrelevant on the Docs sub-tab — hide it there and
    // restore it when the user switches back to a data-driven sub-tab.
    $('#' + id + '-tabs').on('tabsactivate', function (event, ui) {
        const tl = el('timeline-container');
        if (tl) {
            const is_docs = ui.newPanel && ui.newPanel.attr('id') === id + '-docs';
            tl.style.display = is_docs ? 'none' : '';
        }
        const sfx = ui.newPanel ? String(ui.newPanel.attr('id')).replace(id + '-', '') : '';
        if (sfx) { try { localStorage.setItem('microdep-tracetree-subtab', sfx); } catch (_) {} }
        // A topology laid out while its sub-tab was hidden has no usable size:
        // reshape and fit it when the sub-tab is opened.
        if (sfx === 'topo' && tree) setTimeout(function () { try { tree.redraw(); } catch (_) {} settle_layout(tree); }, 50);
        // The Paths view is drawn when it is opened: it needs the pane's real
        // width, and it would be wasted work to redraw it on every slice change
        // while it is hidden.
        if (ui.newPanel && ui.newPanel.attr('id') === id + '-paths') render_paths();
        if (ui.newPanel && ui.newPanel.attr('id') === id + '-tline') render_tline();
    });
    bind_paths_controls();
    bind_tline_controls();
    // a hidden pane has no widths: the variant boxes are sized once it is shown
    if (window.ResizeObserver) {
        const trace_ro = new ResizeObserver(function () { if (variants_unfit) fit_variant_boxes(); });
        trace_ro.observe(el('trace'));
        cleanups.push(function () { trace_ro.disconnect(); });
    }

    // The tree container is sized by CSS now: its grid row fills the tab, so the
    // graph follows the window instead of being pinned to 55% of the viewport
    // height by an inline style (which won regardless of the available space and
    // left the lower part of the tab empty).

    bind_buttons();

    // Build mother slice from arguments
    if (time_start) {
        mother.start = time_start * msts;
    }
    if (time_end) {
        mother.end = time_end * msts;
    }

    const asked = mother.start && mother.end;   // a given period is kept as it is, so Prev/Next step by it
    if (!mother.start) {
        if (!mother.end)
            mother.end = Date.now() / 1000 * msts;
        mother.start = mother.end - mother.range;
    }
    if (asked) mother.range = mother.end - mother.start;
    else mother.start = Math.floor(mother.start / mother.range) * mother.range;
    if (!mother.end)
        mother.end = mother.start + mother.range;
    mother.slice_count = Math.floor(mother.range / compute_slice_size(mother.range));
    mother.slice_no = 0;
    current_slice = mother;

    // Init timeline
    init_timeline();

    // Start loading data
    if (params.mahost) {
        fetch_and_plot_json(mother);
    }
}
