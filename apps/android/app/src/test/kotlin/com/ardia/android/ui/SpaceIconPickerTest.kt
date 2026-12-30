package com.ardia.android.ui

import com.ardia.design.ArdiaSymbols
import com.ardia.mobile.IconFace
import com.ardia.mobile.iconFace
import com.ardia.mobile.spaceIconChoices
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class SpaceIconPickerTest {
    @Test
    fun everyDesktopIconHasAUniqueKeyAndRenders() {
        val choices = spaceIconChoices("")
        assertEquals(choices.size, choices.distinctBy { it.icon }.size)
        for (choice in choices) {
            val face = iconFace(choice.icon)
            assertNotNull(choice.icon, face)
            if (face is IconFace.Symbol) assertNotNull(face.name, ArdiaSymbols.named(face.name))
        }
    }
}
