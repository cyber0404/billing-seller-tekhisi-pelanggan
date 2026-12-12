package net.gobes.billing

import android.app.Application
import net.gobes.billing.data.pref.SessionManager

class CustomerApplication : Application() {
    companion object {
        lateinit var sessionManager: SessionManager
            private set
    }

    override fun onCreate() {
        super.onCreate()
        sessionManager = SessionManager(applicationContext)
    }
}
