package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.ExecutorError
import com.asystemofcells.loop.engine.Executor
import com.asystemofcells.loop.engine.LoopRunDriver
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking

/** web/loop-engine/test/conformance/scripted-driver.js: a small scripted LoopRunDriver run for the progress and summary
 *  kinds. Attempt { deltas?, usage?, return? | throw: {message, name?} }; attempt n of a key uses entry n, the last repeats. */
object ScriptedDriver {

    @Suppress("UNCHECKED_CAST")
    fun <T> run(input: Map<*, *>, then: suspend (LoopRunDriver.Outcome) -> T): T = runBlocking {
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val executors = LinkedHashMap<String, Executor>()
            for ((k, s) in (input["executors"] as? Map<*, *>).orEmpty()) {
                val script = s as List<*>
                var n = 0
                executors[k as String] = Executor { _, _, ctx ->
                    val a = (script[minOf(n++, script.size - 1)] as? Map<*, *>).orEmpty()
                    for (d in (a["deltas"] as? List<*>).orEmpty()) ctx.delta(d as String?)
                    (a["usage"] as? Map<String, Any?>)?.let { ctx.reportUsage(it) }
                    (a["throw"] as? Map<*, *>)?.let { t -> throw ExecutorError(t["message"] as? String ?: "scripted failure", name = (t["name"] as? String)?.ifEmpty { null } ?: "Error") }
                    if (a.containsKey("return")) a["return"] else "ok"
                }
            }
            val o = (input["options"] as? Map<*, *>).orEmpty()
            val driver = LoopRunDriver(executors, idGenerator = { "run_vector" })
            val out = driver.start(scope, input["definition"] as Map<*, *>, input["objective"] as? String ?: "go", LoopRunDriver.StartOptions(
                params = (input["params"] as? Map<String, Any?>) ?: emptyMap(),
                tierOf = (o["tiers"] as? Map<*, *>)?.let(ScenarioKinds::tierOfFrom),
                budget = o["budget"] as? Map<*, *>, hardCap = (o["hardCap"] as? Number)?.toInt() ?: 24,
            )).promise.await()
            then(out)
        } finally { scope.cancel() }
    }
}
