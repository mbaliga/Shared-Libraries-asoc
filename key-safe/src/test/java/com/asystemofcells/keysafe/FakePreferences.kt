package com.asystemofcells.keysafe

import android.content.SharedPreferences
import java.lang.reflect.Proxy

/**
 * A preferences file in memory. [SharedPreferences] is a plain interface, so no Android code runs.
 * Only text works; anything [KeySafe] should not be calling fails the test.
 */
internal class FakePreferences private constructor(
    val values: MutableMap<String, String>,
    private val switch: Switch,
) : SharedPreferences by reader(values, switch) {

    constructor() : this(java.util.Collections.synchronizedMap(LinkedHashMap()), Switch())

    class Switch(@Volatile var failWrites: Boolean = false)

    /** A full or read-only disk: commit() answers false and changes nothing. */
    var failWrites: Boolean by switch::failWrites

    private companion object {
        fun reader(values: MutableMap<String, String>, switch: Switch) = fake<SharedPreferences> { name, args ->
            when (name) {
                "getString" -> values[args[0]] ?: args[1]
                "contains" -> args[0] in values
                "edit" -> editor(values, switch)
                else -> error("KeySafe should not call $name()")
            }
        }

        fun editor(values: MutableMap<String, String>, switch: Switch): SharedPreferences.Editor {
            val changes = mutableListOf<() -> Unit>()
            lateinit var editor: SharedPreferences.Editor
            editor = fake { name, args ->
                when (name) {
                    "putString" -> editor.also { changes += { values[args[0] as String] = args[1] as String } }
                    "remove" -> editor.also { changes += { values.remove(args[0]) } }
                    "commit" -> !switch.failWrites.also { failed -> if (!failed) changes.forEach { it() } }
                    else -> error("KeySafe should not call $name()")
                }
            }
            return editor
        }

        inline fun <reified T> fake(crossinline answer: (name: String, args: Array<out Any?>) -> Any?): T =
            Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, args ->
                answer(method.name, args ?: emptyArray())
            } as T
    }
}
