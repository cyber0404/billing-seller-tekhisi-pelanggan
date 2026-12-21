package net.gobes.billing

import android.app.Application
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.util.CrashLog

class CustomerApplication : Application() {
    companion object {
        lateinit var sessionManager: SessionManager
            private set
    }

    override fun onCreate() {
        super.onCreate()
        CrashLog.install(this)
        sessionManager = SessionManager(applicationContext)
    }
}
