package com.lifesync.app.backup

/**
 * 嚴格的 JSON 讀寫，行為和 JavaScript 的 JSON.parse／JSON.stringify 一樣（只給 manifest.json 用）。
 * 不用 org.json：它太寬鬆（單引號、沒引號的鍵都收），而且 Android 內建的和電腦上測試用的那份對重複的鍵處理不同。
 * - 物件 → LinkedHashMap（重複的鍵後面的蓋過前面的，和 JSON.parse 一樣）；陣列 → List；數字一律 Double；
 *   字串 → String（\uD800 這種落單的代理字元照收）；true/false → Boolean；null → null。
 * - 空白只認空格、\t、\n、\r；最多巢狀 [MAX_DEPTH] 層（JSON.parse 沒有上限，但 manifest 不會那麼深）。
 */
object StrictJson {
    class JsonException(message: String) : Exception(message)

    const val MAX_DEPTH = 512

    fun parse(text: String): Any? {
        val p = Parser(text)
        p.skipWs()
        val v = p.value(0)
        p.skipWs()
        if (p.pos != text.length) throw JsonException("Unexpected text after JSON at ${p.pos}")
        return v
    }

    /** JSON.stringify 對字串的寫法：" \ 和控制字元跳脫（\b \f \n \r \t，其他 \u00xx 小寫），落單的代理字元寫成 \udxxx */
    fun quote(s: String): String {
        val sb = StringBuilder(s.length + 2)
        sb.append('"')
        var i = 0
        while (i < s.length) {
            val c = s[i]
            when {
                c == '"' -> sb.append("\\\"")
                c == '\\' -> sb.append("\\\\")
                c == '\b' -> sb.append("\\b")
                c == '\u000c' -> sb.append("\\f")
                c == '\n' -> sb.append("\\n")
                c == '\r' -> sb.append("\\r")
                c == '\t' -> sb.append("\\t")
                c.code < 0x20 -> sb.append("\\u").append(String.format("%04x", c.code))
                Character.isHighSurrogate(c) && i + 1 < s.length && Character.isLowSurrogate(s[i + 1]) -> {
                    sb.append(c).append(s[i + 1])
                    i++
                }
                Character.isSurrogate(c) -> sb.append("\\u").append(String.format("%04x", c.code))
                else -> sb.append(c)
            }
            i++
        }
        sb.append('"')
        return sb.toString()
    }

    private class Parser(val s: String) {
        var pos = 0

        fun fail(what: String): Nothing = throw JsonException("$what at $pos")

        fun skipWs() {
            while (pos < s.length) {
                val c = s[pos]
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++ else break
            }
        }

        fun value(depth: Int): Any? {
            if (depth > MAX_DEPTH) fail("Too deep")
            if (pos >= s.length) fail("Unexpected end")
            return when (val c = s[pos]) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> if (c == '-' || c in '0'..'9') num() else fail("Unexpected character")
            }
        }

        fun literal(word: String, v: Any?): Any? {
            if (!s.startsWith(word, pos)) fail("Unexpected character")
            pos += word.length
            return v
        }

        fun obj(depth: Int): Map<String, Any?> {
            pos++
            val map = LinkedHashMap<String, Any?>()
            skipWs()
            if (pos < s.length && s[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWs()
                if (pos >= s.length || s[pos] != '"') fail("Expected a key")
                val key = str()
                skipWs()
                if (pos >= s.length || s[pos] != ':') fail("Expected ':'")
                pos++
                skipWs()
                map[key] = value(depth + 1)
                skipWs()
                if (pos >= s.length) fail("Unexpected end")
                when (s[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> fail("Expected ',' or '}'")
                }
            }
        }

        fun arr(depth: Int): List<Any?> {
            pos++
            val list = ArrayList<Any?>()
            skipWs()
            if (pos < s.length && s[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                skipWs()
                list.add(value(depth + 1))
                skipWs()
                if (pos >= s.length) fail("Unexpected end")
                when (s[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> fail("Expected ',' or ']'")
                }
            }
        }

        fun str(): String {
            pos++
            val sb = StringBuilder()
            while (true) {
                if (pos >= s.length) fail("Unterminated string")
                val c = s[pos++]
                when {
                    c == '"' -> return sb.toString()
                    c == '\\' -> {
                        if (pos >= s.length) fail("Unterminated string")
                        when (val e = s[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000c')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > s.length) fail("Bad \\u escape")
                                var code = 0
                                for (k in 0 until 4) {
                                    val d = Character.digit(s[pos + k], 16)
                                    if (d < 0 || s[pos + k].code > 0x7f) fail("Bad \\u escape")
                                    code = code * 16 + d
                                }
                                pos += 4
                                sb.append(code.toChar())
                            }
                            else -> fail("Bad escape '$e'")
                        }
                    }
                    c.code < 0x20 -> fail("Control character in string")
                    else -> sb.append(c)
                }
            }
        }

        fun num(): Double {
            val start = pos
            if (s[pos] == '-') pos++
            if (pos >= s.length) fail("Bad number")
            if (s[pos] == '0') {
                pos++
            } else if (s[pos] in '1'..'9') {
                while (pos < s.length && s[pos] in '0'..'9') pos++
            } else {
                fail("Bad number")
            }
            if (pos < s.length && s[pos] == '.') {
                pos++
                if (pos >= s.length || s[pos] !in '0'..'9') fail("Bad number")
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            if (pos < s.length && (s[pos] == 'e' || s[pos] == 'E')) {
                pos++
                if (pos < s.length && (s[pos] == '+' || s[pos] == '-')) pos++
                if (pos >= s.length || s[pos] !in '0'..'9') fail("Bad number")
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            return s.substring(start, pos).toDouble()
        }
    }
}
