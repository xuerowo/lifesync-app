package com.lifesync.app.gallery

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build

/**
 * 目前的網路：有沒有連上、是不是不計流量（Wi-Fi 這類），給「下載全部圖片」判斷（第 5 階段計畫 D9）。
 *
 * @param connected 有網路而且系統確認過真的連得到網際網路（NET_CAPABILITY_VALIDATED）
 * @param unmetered 連上了，而且是不計流量的網路（NOT_METERED，或 Android 11 起的 TEMPORARILY_NOT_METERED）
 * @param transport 用哪種網路（"wifi"、"cellular"、"ethernet"、"vpn"、"other"；沒有網路是 "none"）
 */
data class NetworkStatus(val connected: Boolean, val unmetered: Boolean, val transport: String) {
    companion object {
        val NONE = NetworkStatus(connected = false, unmetered = false, transport = "none")

        /** 從系統讀到的網路能力 → 判斷結果（拆出來才能在電腦上測） */
        fun decide(capabilities: NetworkFacts?): NetworkStatus {
            if (capabilities == null) return NONE
            val connected = capabilities.internet && capabilities.validated
            val unmetered = connected && (capabilities.notMetered || capabilities.temporarilyNotMetered)
            return NetworkStatus(connected, unmetered, transportOf(capabilities.transports))
        }

        /** 好幾種同時有時（例如 VPN 走 Wi-Fi），照這個順序取第一個 */
        private val TRANSPORT_ORDER = listOf(Transport.WIFI, Transport.ETHERNET, Transport.CELLULAR, Transport.VPN)

        private fun transportOf(transports: Set<Transport>): String {
            val first = TRANSPORT_ORDER.firstOrNull { it in transports } ?: return if (transports.isEmpty()) "none" else "other"
            return first.js
        }
    }
}

/** 網路種類（js 是回給畫面的字） */
enum class Transport(val js: String) {
    WIFI("wifi"),
    CELLULAR("cellular"),
    ETHERNET("ethernet"),
    VPN("vpn"),
    OTHER("other"),
}

/**
 * 目前使用中的網路有哪些能力（系統的 NetworkCapabilities 拆成一般的值）。
 * @param temporarilyNotMetered 只有 Android 11（API 30）起才有；舊版一律 false
 */
data class NetworkFacts(
    val internet: Boolean,
    val validated: Boolean,
    val notMetered: Boolean,
    val temporarilyNotMetered: Boolean,
    val transports: Set<Transport>,
)

/** 在 Android 上讀目前使用中的網路（要 ACCESS_NETWORK_STATE 權限） */
object AndroidNetworkReader {
    fun read(context: Context): NetworkStatus {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return NetworkStatus.NONE
        val network = cm.activeNetwork ?: return NetworkStatus.NONE
        val caps = cm.getNetworkCapabilities(network) ?: return NetworkStatus.NONE
        val transports = buildSet {
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) add(Transport.WIFI)
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) add(Transport.CELLULAR)
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) add(Transport.ETHERNET)
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) add(Transport.VPN)
            if (isEmpty()) add(Transport.OTHER)
        }
        val facts = NetworkFacts(
            internet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
            validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
            notMetered = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
            temporarilyNotMetered = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_TEMPORARILY_NOT_METERED),
            transports = transports,
        )
        return NetworkStatus.decide(facts)
    }
}
