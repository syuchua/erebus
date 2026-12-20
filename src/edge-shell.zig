//! Restricted freestanding shell interpreter. It has no host imports.
//! Grammar: fetch URL | grep [-i] TEXT | head [-n] N > /workspace|/r2/KEY
//!        cat /workspace|/r2/KEY [| grep ... | head ...]
const std = @import("std");

const cap = 64 * 1024;
const max_tokens = 24;
const max_token_len = 2048;
var input: [cap]u8 = undefined;
var tokens: [max_tokens][max_token_len]u8 = undefined;
var token_lens: [max_tokens]usize = @splat(0);
var yielded: [4096]u8 = undefined;
var response: [cap]u8 = undefined;
var output: [cap]u8 = undefined;
var yielded_len: usize = 0;
var output_len: usize = 0;
var token_count: usize = 0;
var state: u32 = 0;
var source_kind: enum { fetch, vfs } = .fetch;
var source: []const u8 = "";
var destination: []const u8 = "";
var grep_text: []const u8 = "";
var grep_insensitive = false;
var line_limit: usize = cap;
var vfs_action: enum { source, list, delete } = .source;
var error_code: u32 = 0;

export fn shell_input_ptr() [*]u8 {
    return &input;
}
export fn shell_input_capacity() usize {
    return cap;
}
export fn shell_yield_ptr() [*]const u8 {
    return &yielded;
}
export fn shell_yield_len() usize {
    return yielded_len;
}
export fn shell_response_ptr() [*]u8 {
    return &response;
}
export fn shell_output_ptr() [*]const u8 {
    return &output;
}
export fn shell_output_len() usize {
    return output_len;
}
export fn shell_error_code() u32 {
    return error_code;
}

fn token(i: usize) []const u8 {
    return tokens[i][0..token_lens[i]];
}
fn isSpace(c: u8) bool {
    return c == ' ' or c == '\t' or c == '\r' or c == '\n';
}

fn lex(raw: []const u8) !void {
    token_count = 0;
    var i: usize = 0;
    while (i < raw.len) {
        if (isSpace(raw[i])) {
            i += 1;
            continue;
        }
        if (raw[i] == '|' or raw[i] == '>') {
            if (token_count == max_tokens) return error.TooManyTokens;
            tokens[token_count][0] = raw[i];
            token_lens[token_count] = 1;
            token_count += 1;
            i += 1;
            continue;
        }
        if (token_count == max_tokens) return error.TooManyTokens;
        const idx = token_count;
        var quote: u8 = 0;
        var n: usize = 0;
        while (i < raw.len) : (i += 1) {
            const c = raw[i];
            if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                    continue;
                }
                if (c == '\\' and quote == '"' and i + 1 < raw.len) {
                    i += 1;
                }
            } else {
                if (isSpace(c) or c == '|' or c == '>') break;
                if (c == '\'' or c == '"') {
                    quote = c;
                    continue;
                }
                if (c == '\\' and i + 1 < raw.len) {
                    i += 1;
                }
            }
            if (n == max_token_len) return error.TokenTooLong;
            tokens[idx][n] = raw[i];
            n += 1;
        }
        if (quote != 0) return error.UnclosedQuote;
        if (n == 0) return error.EmptyToken;
        token_lens[idx] = n;
        token_count += 1;
    }
}

fn safeVfsPath(path: []const u8) bool {
    if (!(std.mem.startsWith(u8, path, "/workspace/") or std.mem.startsWith(u8, path, "/r2/"))) return false;
    if (path.len < 4 or path[path.len - 1] == '/') return false;
    if (std.mem.indexOf(u8, path, "\\") != null or std.mem.indexOf(u8, path, "//") != null) return false;
    var parts = std.mem.splitScalar(u8, path, '/');
    while (parts.next()) |part| if (std.mem.eql(u8, part, "..") or std.mem.eql(u8, part, ".")) return false;
    return true;
}

fn safeVfsDirectory(path: []const u8) bool {
    if (!(std.mem.startsWith(u8, path, "/workspace/") or std.mem.startsWith(u8, path, "/r2/"))) return false;
    if (path.len < 4 or path[path.len - 1] != '/') return false;
    if (std.mem.indexOf(u8, path, "\\") != null or std.mem.indexOf(u8, path, "//") != null) return false;
    var parts = std.mem.splitScalar(u8, path, '/');
    while (parts.next()) |part| if (std.mem.eql(u8, part, "..") or std.mem.eql(u8, part, ".")) return false;
    return true;
}

fn jsonString(value: []const u8, out: []u8, cursor: *usize) !void {
    if (cursor.* + 1 >= out.len) return error.YieldTooLarge;
    out[cursor.*] = '"';
    cursor.* += 1;
    for (value) |c| {
        if (c == '"' or c == '\\') {
            if (cursor.* + 2 >= out.len) return error.YieldTooLarge;
            out[cursor.*] = '\\';
            cursor.* += 1;
            out[cursor.*] = c;
            cursor.* += 1;
        } else if (c < 0x20) {
            if (cursor.* + 6 >= out.len) return error.YieldTooLarge;
            const s = std.fmt.bufPrint(out[cursor.* .. cursor.* + 6], "\\u00{x:0>2}", .{c}) catch return error.YieldTooLarge;
            cursor.* += s.len;
        } else {
            if (cursor.* == out.len) return error.YieldTooLarge;
            out[cursor.*] = c;
            cursor.* += 1;
        }
    }
    out[cursor.*] = '"';
    cursor.* += 1;
}

fn setSourceYield() !void {
    var p: usize = 0;
    const prefix = if (source_kind == .fetch) "{\"op\":\"fetch\",\"url\":" else "{\"op\":\"vfs_get\",\"path\":";
    @memcpy(yielded[p .. p + prefix.len], prefix);
    p += prefix.len;
    try jsonString(source, &yielded, &p);
    yielded[p] = '}';
    yielded_len = p + 1;
}

fn setPutYield() !void {
    var p: usize = 0;
    const prefix = "{\"op\":\"vfs_put\",\"path\":";
    @memcpy(yielded[p .. p + prefix.len], prefix);
    p += prefix.len;
    try jsonString(destination, &yielded, &p);
    const tail = std.fmt.bufPrint(yielded[p..], ",\"bytes\":{d}}}", .{output_len}) catch return error.YieldTooLarge;
    yielded_len = p + tail.len;
}

fn setVfsActionYield(op: []const u8) !void {
    var p: usize = 0;
    const prefix = if (std.mem.eql(u8, op, "vfs_list")) "{\"op\":\"vfs_list\",\"path\":" else "{\"op\":\"vfs_del\",\"path\":";
    @memcpy(yielded[p .. p + prefix.len], prefix);
    p += prefix.len;
    try jsonString(source, &yielded, &p);
    yielded[p] = '}';
    yielded_len = p + 1;
}

fn parseHead(i: *usize) !void {
    if (i.* >= token_count or !std.mem.eql(u8, token(i.*), "head")) return error.InvalidCommand;
    i.* += 1;
    if (i.* < token_count and std.mem.eql(u8, token(i.*), "-n")) i.* += 1;
    if (i.* >= token_count) return error.InvalidCommand;
    line_limit = std.fmt.parseInt(usize, token(i.*), 10) catch return error.InvalidCommand;
    if (line_limit > 1000) return error.InvalidCommand;
    i.* += 1;
}

fn parseCommand(raw: []const u8) !void {
    try lex(raw);
    if (token_count == 2 and std.mem.eql(u8, token(0), "ls")) {
        if (!safeVfsDirectory(token(1))) return error.InvalidSource;
        source = token(1);
        vfs_action = .list;
        return;
    }
    if (token_count == 2 and std.mem.eql(u8, token(0), "rm")) {
        if (!safeVfsPath(token(1))) return error.InvalidDestination;
        source = token(1);
        vfs_action = .delete;
        return;
    }
    if (token_count < 2 or (!std.mem.eql(u8, token(0), "fetch") and !std.mem.eql(u8, token(0), "cat"))) return error.InvalidCommand;
    vfs_action = .source;
    source_kind = if (std.mem.eql(u8, token(0), "fetch")) .fetch else .vfs;
    source = token(1);
    if (source.len == 0 or (source_kind == .vfs and !safeVfsPath(source))) return error.InvalidSource;
    grep_text = "";
    grep_insensitive = false;
    line_limit = cap;
    destination = "";
    var i: usize = 2;
    if (i < token_count and std.mem.eql(u8, token(i), "|")) {
        i += 1;
        if (i < token_count and std.mem.eql(u8, token(i), "grep")) {
            i += 1;
            if (i < token_count and std.mem.eql(u8, token(i), "-i")) {
                grep_insensitive = true;
                i += 1;
            }
            if (i >= token_count or std.mem.eql(u8, token(i), "|") or std.mem.eql(u8, token(i), ">")) return error.InvalidCommand;
            grep_text = token(i);
            i += 1;
            if (grep_text.len > 256) return error.GrepPatternTooLong;
            if (i < token_count and std.mem.eql(u8, token(i), "|")) {
                i += 1;
                try parseHead(&i);
            }
        } else {
            try parseHead(&i);
        }
    }
    if (i < token_count and std.mem.eql(u8, token(i), ">")) {
        i += 1;
        if (i + 1 != token_count or !safeVfsPath(token(i))) return error.InvalidDestination;
        destination = token(i);
        i += 1;
    }
    if (i != token_count) return error.InvalidCommand;
}

fn asciiLower(c: u8) u8 {
    return if (c >= 'A' and c <= 'Z') c + 32 else c;
}
fn matches(a: u8, b: u8) bool {
    return (if (grep_insensitive) asciiLower(a) else a) == (if (grep_insensitive) asciiLower(b) else b);
}
fn contains(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (needle.len > haystack.len) return false;
    var prefix: [256]usize = undefined;
    prefix[0] = 0;
    var built: usize = 1;
    var matched: usize = 0;
    while (built < needle.len) {
        if (matches(needle[built], needle[matched])) {
            matched += 1;
            prefix[built] = matched;
            built += 1;
        } else if (matched > 0) {
            matched = prefix[matched - 1];
        } else {
            prefix[built] = 0;
            built += 1;
        }
    }
    var hay_index: usize = 0;
    var needle_index: usize = 0;
    while (hay_index < haystack.len) {
        if (matches(haystack[hay_index], needle[needle_index])) {
            hay_index += 1;
            needle_index += 1;
            if (needle_index == needle.len) return true;
        } else if (needle_index > 0) {
            needle_index = prefix[needle_index - 1];
        } else {
            hay_index += 1;
        }
    }
    return false;
}

fn processBody(bytes: []const u8) !void {
    output_len = 0;
    var lines = std.mem.splitScalar(u8, bytes, '\n');
    var kept: usize = 0;
    while (lines.next()) |line| {
        if (line.len == 0 and lines.index == null) continue;
        if (grep_text.len > 0 and !contains(line, grep_text)) continue;
        if (kept >= line_limit) break;
        if (output_len + line.len + 1 > output.len) return error.OutputTooLarge;
        @memcpy(output[output_len .. output_len + line.len], line);
        output_len += line.len;
        output[output_len] = '\n';
        output_len += 1;
        kept += 1;
    }
}

export fn shell_start(ptr: [*]const u8, len: usize) u32 {
    error_code = 0;
    if (len > cap) { error_code = 3; return 4; }
    @memcpy(input[0..len], ptr[0..len]);
    output_len = 0;
    yielded_len = 0;
    state = 0;
    vfs_action = .source;
    destination = "";
    grep_text = "";
    grep_insensitive = false;
    line_limit = cap;
    parseCommand(input[0..len]) catch |err| {
        error_code = switch (err) {
            error.TooManyTokens, error.TokenTooLong, error.GrepPatternTooLong => 3,
            else => 2,
        };
        state = 4;
        return 4;
    };
    if (vfs_action == .list or vfs_action == .delete) {
        const deleting = vfs_action == .delete;
        setVfsActionYield(if (deleting) "vfs_del" else "vfs_list") catch {
            error_code = 3;
            state = 4;
            return 4;
        };
        state = if (deleting) 7 else 6;
        return state;
    }
    setSourceYield() catch {
        error_code = 3;
        state = 4;
        return 4;
    };
    state = if (source_kind == .fetch) 1 else 3;
    return state;
}

export fn shell_resume(ptr: [*]const u8, len: usize) u32 {
    if (len > cap or (state != 1 and state != 3 and state != 2 and state != 6 and state != 7)) {
        error_code = 3;
        state = 4;
        return 4;
    }
    if (state == 2 or state == 7) {
        state = 5;
        yielded_len = 0;
        return 0;
    }
    processBody(ptr[0..len]) catch {
        error_code = 3;
        state = 4;
        return 4;
    };
    if (destination.len > 0) {
        setPutYield() catch {
            error_code = 3;
            state = 4;
            return 4;
        };
        state = 2;
        return 2;
    }
    state = 5;
    yielded_len = 0;
    return 0;
}

export fn shell_status() u32 {
    return if (state == 5) 0 else if (state == 4) 4 else state;
}
