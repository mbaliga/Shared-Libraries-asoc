package com.asystemofcells.loop.conformance.kinds

object LibraryScript {
    fun run(m: Map<*, *>): Any? = mapOf("harnessError" to "roundtrip op 'library' is not implemented on the JVM yet")
}
