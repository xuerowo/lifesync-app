package com.lifesync.app.gallery

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworkStatusTest {
    private fun facts(
        internet: Boolean = true,
        validated: Boolean = true,
        notMetered: Boolean = false,
        temporarilyNotMetered: Boolean = false,
        vararg transports: Transport,
    ) = NetworkFacts(internet, validated, notMetered, temporarilyNotMetered, transports.toSet())

    @Test
    fun `no active network`() {
        assertEquals(NetworkStatus(false, false, "none"), NetworkStatus.decide(null))
    }

    @Test
    fun `Wi-Fi that is validated and not metered is unmetered`() {
        assertEquals(NetworkStatus(true, true, "wifi"), NetworkStatus.decide(facts(notMetered = true, transports = arrayOf(Transport.WIFI))))
    }

    @Test
    fun `mobile data is connected but metered`() {
        assertEquals(NetworkStatus(true, false, "cellular"), NetworkStatus.decide(facts(transports = arrayOf(Transport.CELLULAR))))
    }

    @Test
    fun `temporarily not metered (Android 11 unlimited 5G) counts as unmetered`() {
        assertEquals(NetworkStatus(true, true, "cellular"), NetworkStatus.decide(facts(temporarilyNotMetered = true, transports = arrayOf(Transport.CELLULAR))))
    }

    @Test
    fun `a metered Wi-Fi (phone hotspot) is not unmetered`() {
        assertEquals(NetworkStatus(true, false, "wifi"), NetworkStatus.decide(facts(transports = arrayOf(Transport.WIFI))))
    }

    @Test
    fun `not validated (captive portal, no internet) is not connected and never unmetered`() {
        assertEquals(NetworkStatus(false, false, "wifi"), NetworkStatus.decide(facts(validated = false, notMetered = true, transports = arrayOf(Transport.WIFI))))
        assertEquals(NetworkStatus(false, false, "wifi"), NetworkStatus.decide(facts(internet = false, notMetered = true, transports = arrayOf(Transport.WIFI))))
    }

    @Test
    fun `transport names and order`() {
        assertEquals("ethernet", NetworkStatus.decide(facts(notMetered = true, transports = arrayOf(Transport.ETHERNET))).transport)
        assertEquals("vpn", NetworkStatus.decide(facts(transports = arrayOf(Transport.VPN))).transport)
        assertEquals("wifi", NetworkStatus.decide(facts(transports = arrayOf(Transport.VPN, Transport.WIFI))).transport)
        assertEquals("other", NetworkStatus.decide(facts(transports = arrayOf(Transport.OTHER))).transport)
        assertEquals("none", NetworkStatus.decide(facts()).transport)
    }
}
