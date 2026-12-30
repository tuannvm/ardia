package com.ardia.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.ardia.android.sync.AndroidSync
import com.ardia.android.theme.MaterialType
import com.ardia.design.ArdiaSymbols
import com.ardia.mobile.ViewProfile
import com.ardia.mobile.spaceIconChoices
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SpaceIconButton(profile: ViewProfile, sync: AndroidSync, incognito: Boolean) {
    var open by remember(profile.syncId) { mutableStateOf(false) }
    val tint = MaterialTheme.colorScheme.onSurface
    IconButton(onClick = { open = true }, modifier = Modifier.semantics { contentDescription = "Change icon for ${profile.name}" }) {
        PickedIcon(profile.icon, 24.dp, tint) { Symbol(ArdiaSymbols.squareStack, size = 24.dp, tint = tint) }
    }
    if (!open) return
    val scope = rememberCoroutineScope()
    var query by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val choices = remember(query) { spaceIconChoices(query) }
    fun pick(icon: String?) {
        if (saving) return
        saving = true
        scope.launch {
            failed = !sync.setSpaceIcon(profile.syncId, icon)
            saving = false
            if (!failed) open = false
        }
    }
    ModalBottomSheet(onDismissRequest = { open = false }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("Space icon", style = MaterialType.titleLarge)
            TextButton(onClick = { pick(null) }, enabled = !saving) { Text("Remove icon") }
        }
        NoPersonalizedLearning(incognito) {
            OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp), label = { Text("Search emoji and symbols") }, singleLine = true)
        }
        if (failed) Text("Couldn’t save the icon. Try again.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.error)
        if (choices.isEmpty()) Text("No matching icons", Modifier.padding(16.dp))
        LazyVerticalGrid(columns = GridCells.Adaptive(48.dp), modifier = Modifier.padding(12.dp)) {
            items(choices, key = { it.icon }) { choice ->
                IconButton(onClick = { pick(choice.icon) }, enabled = !saving, modifier = Modifier.semantics { contentDescription = choice.title }) {
                    PickedIcon(choice.icon, 26.dp, tint) { Text(choice.title, maxLines = 1) }
                }
            }
        }
    }
}
